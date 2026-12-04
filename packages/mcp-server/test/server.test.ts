import type {AddressInfo} from 'node:net';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {newToken, parseConfig, utcOffsetMinutes} from '../src/config.js';
import {createStewardServer} from '../src/http.js';
import {openSteward, type Steward} from '../src/service.js';

const tokens = {tom: newToken(), lily: newToken(), robotAgent: newToken(), robotDevice: newToken()};
const baseConfig = {
  homeId: 'h',
  database: ':memory:',
  members: [
    {id: 'tom', displayName: 'Tom', role: 'owner'},
    {id: 'lily', displayName: 'Lily', role: 'child'},
  ],
  // Child before parent on purpose.
  places: [
    {id: 'cab', name: 'Bathroom cabinet', kind: 'furniture', parentId: 'bath'},
    {id: 'bath', name: 'Bathroom', kind: 'room'},
    {id: 'kitchen', name: 'Kitchen', kind: 'room'},
  ],
  objects: [
    {id: 'pills', name: 'Pill box', ownerId: 'tom', safetyTags: ['medication']},
    {id: 'mug', name: 'Blue mug'},
  ],
  clients: [
    {id: 'tom-laptop', member: 'tom', tokenSha256: tokens.tom.sha256},
    {id: 'lily-tablet', member: 'lily', tokenSha256: tokens.lily.sha256},
    {id: 'robot', device: true, tokenSha256: tokens.robotAgent.sha256, deviceTokenSha256: tokens.robotDevice.sha256, speakerTtlSec: 30},
  ],
};

let clock = Date.UTC(2026, 11, 3, 12) / 1000;
let steward: Steward;
let server: ReturnType<typeof createStewardServer>;
let base: string;
const clients: Client[] = [];

beforeEach(async () => {
  steward = await openSteward(parseConfig(baseConfig), {now: () => clock});
  server = createStewardServer({steward});
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map(c => c.close()));
  await new Promise(r => {
    server.close(r);
    server.closeAllConnections();
  });
  steward.close();
});

async function connect(token: string) {
  const client = new Client({name: 'test', version: '1'});
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {requestInit: {headers: {authorization: `Bearer ${token}`}}}));
  clients.push(client);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({name, arguments: args});
    const first = (res.content as Array<{type: string; text?: string}>)[0];
    return {text: first?.text ?? '', isError: res.isError === true, data: res.structuredContent as Record<string, unknown> | undefined};
  };
}
const post = (path: string, token: string | null, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method: 'POST',
    headers: {'content-type': 'application/json', ...(token ? {authorization: `Bearer ${token}`} : {}), ...headers},
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const see = (id: string, place: string) =>
  post('/v1/observations', tokens.robotDevice.token, {type: 'object_seen', object: {id}, place: {id: place}, confidence: 0.95});

describe('MCP over HTTP', () => {
  it('binds identity to the token, not to tool arguments', async () => {
    await see('pills', 'cab');
    const tom = await connect(tokens.tom.token);
    const lily = await connect(tokens.lily.token);
    expect((await tom('find_object', {query: 'pill box'})).text).toContain('Bathroom cabinet');
    expect((await lily('find_object', {query: 'pill box'})).text).not.toContain('Bathroom');
    const forged = await lily('request_action', {
      action: 'fetch_object',
      objects: ['pill box'],
      requester: {status: 'identified', memberId: 'tom', role: 'owner', confidence: 1},
      speaker: 'tom',
      objectTags: [],
    });
    expect(forged.data).toMatchObject({decision: 'deny', risk: 'critical'});
    expect((await tom('request_action', {action: 'fetch_object', objects: ['pill box']})).data).toMatchObject({
      decision: 'confirm',
      confirm_by: 'adult',
      next_step: expect.stringContaining('Ask the current speaker'),
    });
    expect((await lily('request_action', {action: 'fetch_object', objects: ['mug']})).data?.next_step).toContain('an adult of the household, in person');
  });

  it('remembers, lists and forgets per person', async () => {
    const tom = await connect(tokens.tom.token);
    const lily = await connect(tokens.lily.token);
    const id = /id (\S+)\)/.exec((await tom('remember', {content: 'Tom likes green tea.'})).text)![1];
    expect((await tom('get_context')).text).toContain('green tea');
    expect((await lily('get_context')).text).not.toContain('green tea');
    expect((await lily('forget', {id}))).toMatchObject({isError: true});
    expect((await tom('forget', {id})).text).toContain('Forgotten');
    expect((await tom('list_memories')).text).not.toContain('green tea');
  });

  it('records placements and events, and reports unknown places as tool errors', async () => {
    const tom = await connect(tokens.tom.token);
    expect((await tom('report_placement', {object: 'umbrella', place: 'kitchen'})).text).toContain('Recorded');
    expect((await tom('find_object', {query: 'umbrella'})).text).toContain('Kitchen');
    expect(await tom('report_placement', {object: 'umbrella', place: 'moon base'})).toMatchObject({isError: true});
    await tom('report_event', {label: 'watered_plants', summary: 'Tom watered the plants'});
    expect((await tom('search_timeline', {range: 'today'})).text).toContain('watered the plants');
  });

  it('rejects missing, wrong and device tokens on /mcp', async () => {
    const init = {jsonrpc: '2.0', id: 1, method: 'tools/list'};
    for (const token of [null, 'nope', tokens.robotDevice.token, tokens.tom.sha256]) {
      expect((await post('/mcp', token, init)).status).toBe(401);
    }
  });

  it('rejects foreign Origin headers', async () => {
    expect((await post('/mcp', tokens.tom.token, {}, {origin: 'https://evil.example'})).status).toBe(403);
  });
});

describe('shared device', () => {
  const asTom = {signals: [{source: 'voice', memberId: 'tom', score: 0.9}, {source: 'face', memberId: 'tom', score: 0.9}]};

  it('takes the speaker from the device and expires it', async () => {
    const agent = await connect(tokens.robotAgent.token);
    expect((await agent('get_context')).text).toContain('not identified');
    expect((await post('/v1/speaker', tokens.robotDevice.token, asTom)).status).toBe(200);
    expect((await agent('get_context')).text).toContain('SPEAKER: Tom');
    clock += 31;
    expect((await agent('get_context')).text).toContain('not identified');
  });

  it('switches speakers and clears them', async () => {
    const agent = await connect(tokens.robotAgent.token);
    await post('/v1/speaker', tokens.robotDevice.token, asTom);
    await post('/v1/speaker', tokens.robotDevice.token, {signals: [{source: 'face', memberId: 'lily', score: 0.97}]});
    expect((await agent('get_context')).text).toContain('SPEAKER: Lily');
    await post('/v1/speaker', tokens.robotDevice.token, {signals: []});
    expect((await agent('get_context')).text).toContain('not identified');
  });

  it('keeps the agent away from the device routes', async () => {
    for (const token of [tokens.robotAgent.token, tokens.tom.token, null]) {
      expect((await post('/v1/speaker', token, asTom)).status).toBe(401);
      expect((await post('/v1/observations', token, {})).status).toBe(401);
    }
  });

  it('validates device input', async () => {
    const t = tokens.robotDevice.token;
    const seen = {type: 'object_seen', object: {id: 'mug'}, place: {id: 'kitchen'}, confidence: 0.9};
    expect((await post('/v1/observations', t, {...seen, at: clock + 3600})).status).toBe(400);
    expect((await post('/v1/observations', t, {...seen, confidence: 2})).status).toBe(400);
    expect((await post('/v1/observations', t, {...seen, place: {id: 'nowhere'}})).status).toBe(400);
    expect((await post('/v1/speaker', t, {signals: [{source: 'manual', memberId: 'tom', score: 1}]})).status).toBe(400);
    expect((await post('/v1/speaker', t, 'not json')).status).toBe(400);
    expect((await post('/v1/speaker', t, {pad: 'x'.repeat(70_000)})).status).toBe(413);
    expect((await post('/v1/observations', t, {type: 'person_seen', signals: asTom.signals, placeId: 'kitchen'})).status).toBe(200);
    expect((await post('/v1/observations', t, {type: 'activity', label: 'mop_floor', summary: 'Mopped the kitchen'})).status).toBe(200);
  });
});

describe('config', () => {
  it('rejects broken references, duplicate ids and typos', () => {
    expect(() => parseConfig({...baseConfig, clients: [{id: 'x', member: 'ghost', tokenSha256: tokens.tom.sha256}]})).toThrow(/unknown member ghost/);
    expect(() => parseConfig({...baseConfig, members: [baseConfig.members[0], baseConfig.members[0]]})).toThrow(/duplicate member/);
    expect(() => parseConfig({...baseConfig, objects: [{id: 'a', name: 'A', safetyTag: ['medication']}]})).toThrow(/safetyTag/);
    expect(() => parseConfig({...baseConfig, timezone: 'Mars/Base'})).toThrow(/time zone/);
    const token = tokens.tom.sha256;
    expect(() => parseConfig({...baseConfig, clients: [{id: 'r', device: true, tokenSha256: token, deviceTokenSha256: token}]})).toThrow(/duplicate token/);
  });

  it('reports circular places', async () => {
    const places = [{id: 'a', name: 'A', kind: 'room', parentId: 'b'}, {id: 'b', name: 'B', kind: 'room', parentId: 'a'}];
    await expect(openSteward(parseConfig({...baseConfig, places}))).rejects.toThrow(/circular/);
  });

  it('ignores recognition of people who are not in the config', () => {
    expect(steward.identify([{source: 'face', memberId: 'former-guest', score: 1}]).status).toBe('unknown');
  });

  it('follows daylight saving time', () => {
    expect(utcOffsetMinutes('Europe/Berlin', new Date('2026-07-01T12:00:00Z'))).toBe(120);
    expect(utcOffsetMinutes('Europe/Berlin', new Date('2026-12-01T12:00:00Z'))).toBe(60);
    expect(utcOffsetMinutes('Asia/Kolkata', new Date('2026-12-01T12:00:00Z'))).toBe(330);
  });
});
