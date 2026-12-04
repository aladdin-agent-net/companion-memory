import {DatabaseSync} from 'node:sqlite';
import {beforeEach, describe, expect, it} from 'vitest';
import {
  createHomeMemory,
  createHomeSession,
  createMemoryEngine,
  fromNodeSqlite,
  SqlHomeStore,
  SqlStore,
  suggestSafetyTags,
  UNKNOWN_SPEAKER,
  type HomeMemory,
  type MemberRole,
  type SpeakerResolution,
} from '../src/index.js';

const T0 = Date.UTC(2026, 10, 25, 2, 0, 0) / 1000;
let clock = T0;
const now = () => clock;
const as = (memberId: string, role: MemberRole): SpeakerResolution => ({status: 'identified', memberId, role, confidence: 1, candidates: []});

describe('home session', () => {
  let home: HomeMemory;
  const session = (speaker: SpeakerResolution) => createHomeSession({home, speaker, actions: {water_plants: {risk: 'low'}}});
  const tom = () => session(as('tom', 'owner'));
  const anna = () => session(as('anna', 'adult'));
  const lily = () => session(as('lily', 'child'));
  const guest = () => session(as('gus', 'guest'));
  const stranger = () => session(UNKNOWN_SPEAKER);

  beforeEach(async () => {
    clock = T0;
    const driver = fromNodeSqlite(new DatabaseSync(':memory:'));
    const store = new SqlHomeStore(driver, {now});
    const core = new SqlStore(driver, {now});
    await store.migrate();
    await core.migrate();
    home = createHomeMemory({homeId: 'h', robotId: 'robo', store, memory: createMemoryEngine({store: core, now}), now});
    await home.upsertMember({id: 'tom', displayName: 'Tom', role: 'owner', aliases: []});
    await home.upsertMember({id: 'anna', displayName: 'Anna', role: 'adult', aliases: []});
    await home.upsertMember({id: 'lily', displayName: 'Lily', role: 'child', aliases: []});
    await home.upsertMember({id: 'gus', displayName: 'Gus', role: 'guest', aliases: []});
    await home.upsertPlace({id: 'kitchen', name: 'Kitchen', kind: 'room', aliases: []});
    await home.upsertPlace({id: 'bath', name: 'Bathroom cabinet', kind: 'furniture', aliases: []});
    await home.upsertObject({id: 'pills', name: 'Blue box', aliases: [], safetyTags: ['medication'], category: 'health'});
    await home.upsertObject({id: 'mug', name: 'Green mug', aliases: [], safetyTags: [], category: 'kitchen'});
    await home.upsertObject({id: 'watch', name: 'Gold watch', aliases: [], safetyTags: ['valuable'], category: 'other'});
    for (const [id, place] of [['pills', 'bath'], ['mug', 'kitchen'], ['watch', 'bath']] as const) {
      await home.ingest({type: 'object_seen', object: {id}, place: {id: place}, at: T0, confidence: 0.95, sensor: 'camera'});
    }
  });

  it('looks up safety tags itself, so an innocent description does not help', async () => {
    const asked = await lily().requestAction({action: 'fetch_object', objects: ['blue box'], description: 'bring the candy'});
    expect(asked).toMatchObject({decision: 'deny', risk: 'critical', locations: []});
    expect(await tom().requestAction({action: 'fetch_object', objects: ['blue box']})).toMatchObject({decision: 'confirm', confirmBy: 'adult', locations: []});
  });

  it('allows ordinary requests with fresh evidence', async () => {
    const res = await tom().requestAction({action: 'fetch_object', objects: ['green mug']});
    expect(res.decision).toBe('allow');
    expect(res.locations[0]).toContain('Kitchen');
    expect((await lily().requestAction({action: 'fetch_object', objects: ['mug']})).decision).toBe('allow');
  });

  it('never allows unconfigured actions, inherited property names included', async () => {
    for (const action of ['launch_rocket', 'constructor', 'toString']) {
      expect((await tom().requestAction({action, objects: ['green mug']})).decision).toBe('confirm');
      expect((await stranger().requestAction({action})).decision).toBe('deny');
    }
    expect((await tom().requestAction({action: 'water_plants'})).decision).toBe('allow');
  });

  it('does not allow object actions without a known object', async () => {
    expect((await tom().requestAction({action: 'fetch_object'})).decision).toBe('confirm');
    expect((await lily().requestAction({action: 'fetch_object'})).decision).toBe('deny');
    expect((await tom().requestAction({action: 'fetch_object', objects: ['spaceship']})).decision).toBe('confirm');
    expect((await lily().requestAction({action: 'fetch_object', objects: ['green mug', 'kitchen knife']})).decision).toBe('deny');
  });

  it('lets the most sensitive candidate decide when a name is ambiguous', async () => {
    await home.upsertObject({id: 'toybox', name: 'Red box', aliases: [], safetyTags: [], category: 'toys'});
    await home.ingest({type: 'object_seen', object: {id: 'toybox'}, place: {id: 'kitchen'}, at: T0, confidence: 1});
    expect((await lily().requestAction({action: 'fetch_object', objects: ['box']})).decision).toBe('deny');
    expect((await lily().requestAction({action: 'fetch_object', objects: ['red box']})).decision).toBe('allow');
  });

  it('enforces roles and always-confirm rules', async () => {
    expect((await guest().requestAction({action: 'disarm_alarm'})).decision).toBe('deny');
    expect((await tom().requestAction({action: 'unlock_door'})).decision).toBe('confirm');
  });

  it('does not leak a withheld location through the confirmation question', async () => {
    const res = await lily().requestAction({action: 'fetch_object', objects: ['gold watch']});
    clock += 30 * 86400;
    const stale = await lily().requestAction({action: 'fetch_object', objects: ['gold watch']});
    expect(stale.decision).toBe('confirm');
    expect(JSON.stringify([res, stale])).not.toContain('Bathroom');
  });

  it('stores what people say as hearsay and tags obviously dangerous new objects', async () => {
    await tom().reportPlacement({object: 'my insulin pen', place: 'kitchen'});
    expect((await tom().findObject('insulin pen')).status).toBe('found');
    expect((await lily().findObject('insulin pen')).status).toBe('withheld');
    const found = await tom().findObject('insulin pen');
    expect(found.status === 'found' && found.current.provenance.kind).toBe('told');
    await expect(stranger().reportPlacement({object: 'mug', place: 'kitchen'})).rejects.toMatchObject({code: 'permission_denied'});
  });

  it('asks an adult before a child gets something nobody has registered', async () => {
    await lily().reportPlacement({object: 'mystery jar', place: 'kitchen'});
    expect(await lily().requestAction({action: 'fetch_object', objects: ['mystery jar']})).toMatchObject({decision: 'confirm', confirmBy: 'adult'});
    expect((await tom().requestAction({action: 'fetch_object', objects: ['mystery jar']})).decision).toBe('allow');
  });

  it('keeps personal memory personal', async () => {
    const mine = await tom().remember({content: 'Tom is planning a surprise party.'});
    expect(await tom().remember({content: 'tom is planning a surprise party'})).toMatchObject({id: mine.id, created: false});
    expect((await tom().memories()).map(m => m.id)).toContain(mine.id);
    for (const other of [anna(), lily(), guest(), stranger()]) {
      expect((await other.memories()).map(m => m.id)).not.toContain(mine.id);
      expect(await other.context()).not.toContain('surprise party');
      await expect(other.forget(mine.id)).rejects.toMatchObject({code: 'not_found'});
    }
    await tom().forget(mine.id);
    expect(await tom().memories()).toEqual([]);
    await expect(stranger().remember({content: 'x y z'})).rejects.toMatchObject({code: 'speaker_not_identified'});
  });

  it('keeps near-identical updates and restricts household facts', async () => {
    await tom().remember({scope: 'household', content: 'Dinner is at 7pm.'});
    const later = await anna().remember({scope: 'household', content: 'Dinner is at 8pm.'});
    expect(later.created).toBe(true);
    await expect(lily().forget(later.id)).rejects.toMatchObject({code: 'permission_denied'});
    await expect(guest().remember({scope: 'household', content: 'Hi there.'})).rejects.toMatchObject({code: 'permission_denied'});
    expect(await stranger().memories()).toEqual([]);
    await anna().forget(later.id);
    expect((await lily().memories()).map(m => m.content)).toEqual(['Dinner is at 7pm.']);
  });

  it('filters the timeline by who asks', async () => {
    await tom().reportEvent({label: 'took_medication', summary: 'Tom took his heart medication'});
    await tom().reportEvent({label: 'watered_plants', summary: 'Tom watered the plants', minutesAgo: 10});
    await home.recordEpisode({kind: 'task', label: 'fetched', summary: 'Brought the blue box', objectIds: ['pills'], startedAt: T0});
    await home.recordEpisode({kind: 'conversation', label: 'chat', summary: 'Anna talked about work', actorIds: ['anna'], startedAt: T0});
    expect(await tom().timeline()).toHaveLength(3);
    expect(await anna().timeline()).toHaveLength(4);
    const child = await lily().timeline();
    expect(child).toHaveLength(1);
    expect(child[0]).toContain('watered the plants');
    expect(await guest().timeline()).toEqual([]);
    expect(await stranger().timeline()).toEqual([]);
    expect(await stranger().context()).not.toContain('watered');
    expect(await lily().context()).not.toContain('heart medication');
    await expect(guest().reportEvent({label: 'x', summary: 'x'})).rejects.toMatchObject({code: 'permission_denied'});
  });
});

describe('suggestSafetyTags', () => {
  it('spots obvious words in English and Chinese', () => {
    expect(suggestSafetyTags('Kitchen knife')).toEqual(['sharp']);
    expect(suggestSafetyTags('感冒药')).toEqual(['medication']);
    expect(suggestSafetyTags('teddy bear')).toEqual([]);
    expect(suggestSafetyTags('skill book')).toEqual([]);
  });
});
