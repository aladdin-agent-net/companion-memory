import {createHash, randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {SAFETY_TAGS} from 'companion-memory';
import * as z from 'zod/v4';

const id = z.string().regex(/^[\p{L}\p{N}_.-]{1,100}$/u, 'use letters, digits, _ . -');
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'must be a sha256 hex digest; create one with `companion-memory-mcp token`');
const role = z.enum(['owner', 'adult', 'child', 'guest', 'caregiver']);

const timezone = z.string().refine(tz => {
  try {
    new Intl.DateTimeFormat('en', {timeZone: tz});
    return true;
  } catch {
    return false;
  }
}, 'must be an IANA time zone such as Europe/Berlin');

const memberClient = z.strictObject({id, member: id, tokenSha256: sha256});
const deviceClient = z.strictObject({
  id,
  /** A shared robot or speaker: the device's own recognition decides who is talking. */
  device: z.literal(true),
  /** Used by the agent's MCP connection. */
  tokenSha256: sha256,
  /** Used by the device's perception process. Keep it away from the agent. */
  deviceTokenSha256: sha256,
  /** How long an identification stays valid without a new one. */
  speakerTtlSec: z.number().int().min(5).max(3600).default(60),
});

const configSchema = z
  .strictObject({
    homeId: id,
    robotId: id.default('steward'),
    robotName: z.string().min(1).max(60).default('Steward'),
    timezone: timezone.default('UTC'),
    /** SQLite file, relative to the config file. */
    database: z.string().min(1).default('home.db'),
    members: z
      .array(z.strictObject({id, displayName: z.string().min(1).max(100), role, aliases: z.array(z.string()).default([])}))
      .min(1),
    places: z
      .array(
        z.strictObject({
          id,
          name: z.string().min(1).max(100),
          kind: z.enum(['home', 'floor', 'room', 'area', 'furniture', 'container']),
          parentId: id.optional(),
          aliases: z.array(z.string()).default([]),
          mapRef: z.string().optional(),
        }),
      )
      .default([]),
    objects: z
      .array(
        z.strictObject({
          id,
          name: z.string().min(1).max(100),
          aliases: z.array(z.string()).default([]),
          category: z.string().min(1).default('household'),
          ownerId: id.optional(),
          safetyTags: z.array(z.enum(SAFETY_TAGS)).default([]),
        }),
      )
      .default([]),
    /** Extra or changed actions. Anything not listed always needs an adult's confirmation. */
    actions: z
      .record(
        id,
        z.strictObject({
          risk: z.enum(['low', 'medium', 'high', 'critical']),
          alwaysConfirm: z.boolean().default(false),
          needsObject: z.boolean().default(false),
          roles: z.array(role).optional(),
        }),
      )
      .default({}),
    /** Who may connect over HTTP. Not used by stdio. */
    clients: z.array(z.union([memberClient, deviceClient])).default([]),
  })
  .superRefine((c, ctx) => {
    const issue = (message: string) => ctx.addIssue({code: 'custom', message});
    const unique = (what: string, ids: string[]) => {
      for (const dup of new Set(ids.filter((x, i) => ids.indexOf(x) !== i))) issue(`duplicate ${what}: ${dup}`);
    };
    unique('member id', c.members.map(m => m.id));
    unique('place id', c.places.map(p => p.id));
    unique('object id', c.objects.map(o => o.id));
    unique('client id', c.clients.map(x => x.id));
    unique('token', c.clients.flatMap(x => ('device' in x ? [x.tokenSha256, x.deviceTokenSha256] : [x.tokenSha256])));
    const members = new Set(c.members.map(m => m.id));
    for (const x of c.clients) if ('member' in x && !members.has(x.member)) issue(`client ${x.id}: unknown member ${x.member}`);
    for (const o of c.objects) if (o.ownerId && !members.has(o.ownerId)) issue(`object ${o.id}: unknown owner ${o.ownerId}`);
  });

export type StewardConfig = z.infer<typeof configSchema>;
export type ClientConfig = StewardConfig['clients'][number];
export type DeviceClient = Extract<ClientConfig, {device: true}>;

export function parseConfig(input: unknown): StewardConfig {
  const res = configSchema.safeParse(input);
  if (!res.success) throw new Error(`invalid home config:\n${z.prettifyError(res.error)}`);
  return res.data;
}

/** Reads the config and makes the database path absolute. */
export function loadConfig(path: string): StewardConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const config = parseConfig(raw);
  return {...config, database: config.database === ':memory:' ? ':memory:' : resolve(dirname(path), config.database)};
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export function newToken(): {token: string; sha256: string} {
  const token = `cm_${randomBytes(32).toString('base64url')}`;
  return {token, sha256: hashToken(token)};
}

/** Minutes east of UTC right now, so "today" stays right across daylight saving changes. */
export function utcOffsetMinutes(timeZone: string, at = new Date()): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(at);
  const n = (type: string) => Number(parts.find(p => p.type === type)!.value);
  const local = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'));
  return Math.round((local - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}
