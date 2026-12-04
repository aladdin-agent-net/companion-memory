import type {MemoryEngine} from '../engine.js';
import {normalizeFactContent} from '../extract.js';
import {assertInput, MemoryError} from '../errors.js';
import type {MemoryKey} from '../store.js';
import {suggestSafetyTags, UNREVIEWED_CATEGORY} from './classify.js';
import type {HomeMemory, WhereIsAnswer} from './engine.js';
import type {RelativeRange} from './episodes.js';
import type {ActionRisk, MemoryEvidence, SafetyDecision} from './safety.js';
import {isTrustedAdult, memoryAccessFor, type SpeakerResolution} from './speaker.js';
import {resolveObject} from './spatial.js';
import type {Episode, MemberRole, ObjectEntity, SafetyTag} from './types.js';

export type ActionRule = {
  risk: ActionRisk;
  /** Ask a person every time, however good the evidence is. */
  alwaysConfirm?: boolean;
  /** Only these roles may request it. */
  roles?: MemberRole[];
  /** The action makes no sense without an object; without one it is treated as high risk. */
  needsObject?: boolean;
};

/** Actions missing from the rules are treated as high risk and always need an adult's confirmation. */
export const DEFAULT_ACTION_RULES: Record<string, ActionRule> = {
  fetch_object: {risk: 'low', needsObject: true},
  move_object: {risk: 'low', needsObject: true},
  put_away_object: {risk: 'low', needsObject: true},
  turn_on_light: {risk: 'low'},
  turn_off_light: {risk: 'low'},
  clean_floor: {risk: 'low'},
  turn_on_appliance: {risk: 'medium'},
  open_door: {risk: 'high', alwaysConfirm: true},
  unlock_door: {risk: 'high', alwaysConfirm: true},
  disarm_alarm: {risk: 'critical', alwaysConfirm: true, roles: ['owner', 'adult']},
  give_medication: {risk: 'critical', alwaysConfirm: true, needsObject: true, roles: ['owner', 'adult', 'caregiver']},
};

export type HomeSessionOptions = {
  home: HomeMemory;
  /**
   * Who is speaking, established outside the language model: an authenticated client,
   * or a device's own voice / face recognition. Never fill this from model output.
   */
  speaker: SpeakerResolution;
  /** Merged over `DEFAULT_ACTION_RULES`. */
  actions?: Record<string, ActionRule>;
  now?: () => number;
};

export type ActionInput = {
  action: string;
  /** Object names or ids. Tags and locations are looked up, not accepted from the caller. */
  objects?: string[];
  description?: string;
};

export type ActionOutcome = SafetyDecision & {
  action: string;
  objects: Array<{id: string; name: string}>;
  /** Last known locations, only when the action is allowed. */
  locations: string[];
};

export type StoredMemory = {id: string; scope: 'me' | 'household'; content: string};

const UNKNOWN_OBJECT_RISK: ActionRisk = 'high';
const RISKS: ActionRisk[] = ['low', 'medium', 'high', 'critical'];
/** Exact apart from case, spacing and end punctuation: "dinner at 8pm" must not be dropped as a repeat of "dinner at 7pm". */
const sameText = (a: string, b: string) => {
  const n = (s: string) => normalizeFactContent(s).replace(/[.!。！\s]+$/u, '');
  return n(a) === n(b);
};
const atLeast = (a: ActionRisk, b: ActionRisk) => RISKS.indexOf(a) >= RISKS.indexOf(b);

/**
 * The entry point to expose to a language model (MCP, HTTP, tool calls).
 *
 * `HomeMemory` trusts its caller: it takes the requester, safety tags and evidence as arguments.
 * A session is bound to one speaker and looks all of that up, so a model cannot claim another
 * identity, drop a medication tag or invent a fresh sighting.
 */
export function createHomeSession(options: HomeSessionOptions) {
  const {home, speaker} = options;
  const now = options.now ?? home.now;
  const rules = new Map<string, ActionRule>(Object.entries({...DEFAULT_ACTION_RULES, ...options.actions}));
  const access = memoryAccessFor(speaker);

  function scopeKey(scope: 'me' | 'household'): {memory: MemoryEngine; key: MemoryKey} {
    if (!home.memory) throw new MemoryError('invalid_input', 'a core memory engine is required to store facts');
    if (scope === 'household') return {memory: home.memory, key: home.householdKey};
    if (access.personal !== 'read_write' || !speaker.memberId) {
      throw new MemoryError('speaker_not_identified', 'personal memory needs an identified household member');
    }
    return {memory: home.memory, key: home.memberKey(speaker.memberId)};
  }

  async function factsOf(scope: 'me' | 'household'): Promise<StoredMemory[]> {
    const {memory, key} = scopeKey(scope);
    const {facts} = await memory.snapshot(key);
    return [...facts.persona, ...facts.character, ...facts.side].map(f => ({id: f.id, scope, content: f.content}));
  }

  async function remember(input: {content: string; scope?: 'me' | 'household'}): Promise<StoredMemory & {created: boolean}> {
    const scope = input.scope ?? 'me';
    assertInput(typeof input.content === 'string' && input.content.trim(), 'content is required');
    if (scope === 'household' && !access.householdWrite) {
      throw new MemoryError('permission_denied', 'this speaker may not add household facts');
    }
    const {memory, key} = scopeKey(scope);
    const existing = (await factsOf(scope)).find(f => sameText(f.content, input.content));
    if (existing) return {...existing, created: false};
    const fact = await memory.addFact(key, {scope: 'persona', content: input.content});
    return {id: fact.id, scope, content: fact.content, created: true};
  }

  /** Personal memories of the speaker, plus household facts they may read. */
  async function memories(): Promise<StoredMemory[]> {
    if (!home.memory) return [];
    const mine = access.personal === 'read_write' && speaker.memberId ? await factsOf('me') : [];
    const shared = access.householdRead ? await factsOf('household') : [];
    return [...mine, ...shared];
  }

  /** Members delete their own memories; only owners, adults and caregivers delete household facts. */
  async function forget(id: string): Promise<StoredMemory> {
    const target = (await memories()).find(m => m.id === id);
    if (!target) throw new MemoryError('not_found', 'no memory with this id is visible to the speaker');
    if (target.scope === 'household' && !isTrustedAdult(speaker)) {
      throw new MemoryError('permission_denied', 'only an adult in the household can delete household facts');
    }
    const {memory, key} = scopeKey(target.scope);
    await memory.removeFact(key, id);
    return target;
  }

  const findObject = (query: string): Promise<WhereIsAnswer> => home.whereIs(query, {speaker});

  /** The speaker reports where something is. Stored as hearsay ("told"), never as an observation. */
  async function reportPlacement(input: {object: string; place: string}) {
    const res = await home.ingest({type: 'placement_told', speaker, objectLabel: input.object, placeLabel: input.place, at: now()});
    if (res.type !== 'placement_told') throw new Error('unexpected ingest result');
    return res;
  }

  /** The speaker reports that something happened. Stored as told by them. */
  async function reportEvent(input: {label: string; summary: string; minutesAgo?: number}): Promise<Episode> {
    if (!access.householdWrite || !speaker.memberId) {
      throw new MemoryError('permission_denied', 'only identified household members can add to the timeline');
    }
    const at = now() - Math.max(0, Math.floor((input.minutesAgo ?? 0) * 60));
    return home.recordEpisode({
      kind: 'event',
      label: input.label,
      summary: input.summary,
      actorIds: [speaker.memberId],
      startedAt: at,
      provenance: {kind: 'told', sourceId: speaker.memberId, confidence: speaker.confidence, at},
    });
  }

  /** Newest first, limited to what this speaker may see. */
  async function timeline(query: {range?: RelativeRange; text?: string; label?: string; limit?: number} = {}): Promise<string[]> {
    const list = await home.episodes({
      ...(query.range ? {range: query.range} : {}),
      ...(query.text ? {text: query.text} : {}),
      ...(query.label ? {labels: [query.label]} : {}),
      limit: 500,
    });
    const visible = await home.visibleEpisodes(speaker, list);
    return home.describe(visible.slice(0, Math.min(50, Math.max(1, query.limit ?? 20))));
  }

  async function requestAction(input: ActionInput): Promise<ActionOutcome> {
    const rule = rules.get(input.action);
    const forced: string[] = [];
    let risk: ActionRisk = rule?.risk ?? 'high';
    const raise = (to: ActionRisk) => {
      if (!atLeast(risk, to)) risk = to;
    };
    if (!rule) forced.push(`"${input.action}" is not a configured action`);
    if (rule?.alwaysConfirm) forced.push(`${input.action} always needs confirmation`);

    const wanted = [...new Set((input.objects ?? []).map(o => o.trim()).filter(Boolean))];
    if (rule?.needsObject && !wanted.length) {
      raise(UNKNOWN_OBJECT_RISK);
      forced.push('no object was named');
    }

    const all = await home.listObjects();
    const tags = new Set<SafetyTag>(suggestSafetyTags([input.action.replace(/_/g, ' '), input.description ?? '', ...wanted].join(' \n ')));
    const objects = new Map<string, ObjectEntity>();
    for (const query of wanted) {
      const byId = all.find(o => o.id === query);
      const matches = byId ? [{object: byId, score: 1}] : resolveObject(all, query, {speakerId: speaker.memberId});
      const top = matches[0];
      if (!top) {
        raise(UNKNOWN_OBJECT_RISK);
        forced.push(`I don't know any object called "${query}"`);
        continue;
      }
      const close = matches.filter(m => top.score - m.score < 0.15);
      if (close.length > 1) forced.push(`"${query}" could be ${close.map(m => m.object.name).join(' or ')}`);
      // When it is unclear which object is meant, the most sensitive candidate decides.
      for (const m of close) {
        for (const t of [...m.object.safetyTags, ...suggestSafetyTags(m.object.name)]) tags.add(t);
      }
      objects.set(top.object.id, top.object);
    }

    const trusted = isTrustedAdult(speaker);
    const evidence: MemoryEvidence[] = [];
    const locations: string[] = [];
    for (const object of objects.values()) {
      if (object.category === UNREVIEWED_CATEGORY && !trusted) forced.push(`nobody has registered the ${object.name} yet`);
      const internal = await home.whereIs({objectId: object.id});
      if (internal.status !== 'found') {
        forced.push(`I have not seen the ${object.name} yet`);
        continue;
      }
      const shown = await home.whereIs({objectId: object.id}, {speaker});
      const visible = shown.status === 'found';
      evidence.push(visible ? internal.evidence : {...internal.evidence, description: `the ${object.name} is where it was last recorded`});
      if (visible) locations.push(shown.answer);
    }

    const base = {action: input.action, objects: [...objects.values()].map(o => ({id: o.id, name: o.name}))};
    if (rule?.roles && !(speaker.status === 'identified' && speaker.role && rule.roles.includes(speaker.role))) {
      return {...base, decision: 'deny', risk, reasons: [`only ${rule.roles.join(', ')} may request ${input.action}`], confirmBy: 'adult', locations: []};
    }

    const decision = home.checkAction({
      action: input.action,
      ...(input.description ? {description: input.description} : {}),
      risk,
      requester: speaker,
      objectTags: [...tags],
      evidence,
    });
    if (decision.decision === 'deny' || !forced.length) {
      return {...base, ...decision, locations: decision.decision === 'allow' ? locations : []};
    }
    return {
      ...base,
      ...decision,
      decision: 'confirm',
      reasons: [...new Set([...forced, ...decision.reasons])],
      confirmPrompt: decision.confirmPrompt ?? `Please confirm that I should ${input.description?.trim() || input.action.replace(/_/g, ' ')}.`,
      confirmBy: 'adult',
      locations: [],
    };
  }

  return {
    speaker,
    access,
    actions: [...rules.keys()],
    context: (input: {objectQueries?: string[]; recent?: RelativeRange} = {}) => home.buildContext({speaker, ...input}),
    remember,
    memories,
    forget,
    findObject,
    reportPlacement,
    reportEvent,
    timeline,
    requestAction,
  };
}

export type HomeSession = ReturnType<typeof createHomeSession>;
