import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import {hostHeaderValidation, localhostHostValidation, localhostOriginValidation, originValidation, toNodeHandler} from '@modelcontextprotocol/node';
import {createMcpHandler, type AuthInfo} from '@modelcontextprotocol/server';
import type {SkillsExtension} from '@modelcontextprotocol/server/ext/skills';
import {MemoryError, UNKNOWN_SPEAKER, type SpeakerResolution} from 'companion-memory';
import * as z from 'zod/v4';
import {hashToken, type ClientConfig, type DeviceClient} from './config.js';
import {buildServer} from './server.js';
import type {Steward} from './service.js';

const MAX_BODY = 64 * 1024;
const MAX_CLOCK_SKEW_SEC = 60;

const signals = z
  .array(
    z.object({
      source: z.enum(['voice', 'face', 'device', 'self_introduction']),
      memberId: z.string().optional(),
      name: z.string().optional(),
      score: z.number().min(0).max(1),
    }),
  )
  .max(20);
const at = z.number().int().min(0).optional();

const observation = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('object_seen'),
    object: z.strictObject({id: z.string().optional(), label: z.string().max(100).optional(), category: z.string().max(100).optional()}),
    place: z.strictObject({id: z.string().optional(), label: z.string().max(100).optional()}),
    confidence: z.number().min(0).max(1),
    sensor: z.string().max(50).default('camera'),
    at,
  }),
  z.strictObject({type: z.literal('person_seen'), signals, placeId: z.string().optional(), sensor: z.string().max(50).default('camera'), at}),
  z.strictObject({
    type: z.literal('activity'),
    label: z.string().max(80),
    summary: z.string().max(500).optional(),
    kind: z.enum(['activity', 'task', 'event']).default('task'),
    actorIds: z.array(z.string()).max(20).optional(),
    objectIds: z.array(z.string()).max(50).optional(),
    placeId: z.string().optional(),
    confidence: z.number().min(0).max(1).default(1),
    at,
  }),
]);

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store', ...headers});
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'body must be JSON');
  }
}

export type HttpOptions = {
  steward: Steward;
  skills?: SkillsExtension;
  /** Hostnames clients use to reach a server that is not bound to loopback. */
  allowedHosts?: string[];
};

/**
 * - `POST /mcp`: the agent, with the client's token.
 * - `POST /v1/speaker` and `POST /v1/observations`: a device's perception process, with its device token.
 *
 * The agent's token cannot use the `/v1` routes, so a model can neither choose the speaker nor forge an observation.
 */
export function createStewardServer({steward, skills, allowedHosts}: HttpOptions): Server {
  const agents = new Map<string, ClientConfig>();
  const devices = new Map<string, DeviceClient>();
  for (const c of steward.config.clients) {
    agents.set(c.tokenSha256, c);
    if ('device' in c) devices.set(c.deviceTokenSha256, c);
  }
  const current = new Map<string, {speaker: SpeakerResolution; expiresAt: number}>();

  const speakerFor = (client: ClientConfig): SpeakerResolution => {
    if ('member' in client) return steward.member(client.member);
    const s = current.get(client.id);
    return s && s.expiresAt > steward.now() ? s.speaker : UNKNOWN_SPEAKER;
  };

  const bearer = (req: IncomingMessage) => /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const byId = new Map(steward.config.clients.map(c => [c.id, c]));

  const mcp = createMcpHandler(({authInfo}) => {
    const client = authInfo && byId.get(authInfo.clientId);
    if (!client) throw new Error('unauthenticated request reached the MCP handler');
    return buildServer(() => steward.session(speakerFor(client)), skills);
  });
  const mcpNode = toNodeHandler(mcp);
  const validateHost = allowedHosts ? hostHeaderValidation(allowedHosts) : localhostHostValidation();
  const validateOrigin = allowedHosts ? originValidation(allowedHosts) : localhostOriginValidation();

  async function deviceRoute(path: string, req: IncomingMessage, res: ServerResponse, device: DeviceClient) {
    const body = await readJson(req);
    if (path === '/v1/speaker') {
      const input = z.strictObject({signals}).safeParse(body);
      if (!input.success) throw new HttpError(400, z.prettifyError(input.error));
      const speaker = steward.identify(input.data.signals as Parameters<Steward['identify']>[0]);
      current.set(device.id, {speaker, expiresAt: steward.now() + device.speakerTtlSec});
      return send(res, 200, {status: speaker.status, memberId: speaker.memberId, confidence: speaker.confidence, expiresInSec: device.speakerTtlSec});
    }
    const input = observation.safeParse(body);
    if (!input.success) throw new HttpError(400, z.prettifyError(input.error));
    const o = input.data;
    const now = steward.now();
    const when = o.at ?? now;
    // A future timestamp would keep evidence looking fresh.
    if (when > now + MAX_CLOCK_SKEW_SEC) throw new HttpError(400, 'at is in the future');
    const home = steward.home();
    if (o.type === 'object_seen') {
      const r = await home.ingest({type: 'object_seen', object: defined(o.object), place: defined(o.place), confidence: o.confidence, sensor: o.sensor, sensorId: device.id, at: when});
      return send(res, 200, r);
    }
    if (o.type === 'person_seen') {
      const speaker = steward.identify(o.signals as Parameters<Steward['identify']>[0]);
      if (speaker.status !== 'identified') return send(res, 200, {type: 'person_seen', status: speaker.status});
      await home.ingest({type: 'person_seen', signals: [{source: 'manual', memberId: speaker.memberId!, score: speaker.confidence}], at: when, sensor: o.sensor, ...(o.placeId ? {placeId: o.placeId} : {})});
      return send(res, 200, {type: 'person_seen', status: speaker.status, memberId: speaker.memberId});
    }
    const {at: _at, type: _type, ...activity} = o;
    const r = await home.ingest({...defined(activity), type: 'activity', label: o.label, startedAt: when, sensor: device.id});
    return send(res, 200, r.type === 'activity' ? {type: 'activity', episodeId: r.episode.id} : r);
  }

  const server = createServer((req, res) => {
    void (async () => {
      if (!validateHost(req, res) || !validateOrigin(req, res)) return;
      const path = (req.url ?? '/').split('?')[0]!;
      if (path === '/healthz') return send(res, 200, {ok: true});
      const isDevice = path === '/v1/speaker' || path === '/v1/observations';
      if (path !== '/mcp' && !isDevice) throw new HttpError(404, 'not found');

      const token = bearer(req);
      const hash = token && hashToken(token);
      if (isDevice) {
        const device = hash ? devices.get(hash) : undefined;
        if (!device) throw new HttpError(401, 'device token required');
        if (req.method !== 'POST') throw new HttpError(405, 'use POST');
        return deviceRoute(path, req, res, device);
      }
      const client = hash ? agents.get(hash) : undefined;
      if (!client) throw new HttpError(401, 'client token required');
      const auth: AuthInfo = {token: token!, clientId: client.id, scopes: []};
      await mcpNode(Object.assign(req, {auth}), res);
    })().catch((error: unknown) => {
      if (res.headersSent) return void res.end();
      if (error instanceof HttpError) {
        return send(res, error.status, {error: error.message}, error.status === 401 ? {'www-authenticate': 'Bearer'} : {});
      }
      if (error instanceof MemoryError) return send(res, 400, {error: `${error.code}: ${error.message}`});
      console.error('[companion-memory-mcp]', error);
      send(res, 500, {error: 'internal error'});
    });
  });
  server.on('close', () => void mcp.close());
  return server;
}

type Defined<T> = {[K in keyof T]: Exclude<T[K], undefined>};
/** Drop keys whose value is undefined. */
function defined<T extends object>(o: T): Defined<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Defined<T>;
}
