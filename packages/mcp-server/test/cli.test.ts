import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

// Runs the built CLI; `npm test` at the repo root builds first.
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
let dir: string;
let config: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cm-mcp-'));
  config = join(dir, 'home.json');
  execFileSync(process.execPath, [cli, 'init', config]);
});
afterAll(() => rmSync(dir, {recursive: true, force: true}));

async function connect(...extra: string[]) {
  const client = new Client({name: 'test', version: '1'});
  await client.connect(new StdioClientTransport({command: process.execPath, args: [cli, 'stdio', '--config', config, ...extra], stderr: 'ignore'}));
  return client;
}
const textOf = (r: {content?: unknown}) => (r.content as Array<{text: string}>)[0]!.text;

describe('cli', () => {
  it('validates the sample config', () => {
    expect(execFileSync(process.execPath, [cli, 'check', '--config', config], {encoding: 'utf8'})).toContain('OK: 2 members');
  });

  it('will not overwrite an existing config', () => {
    expect(() => execFileSync(process.execPath, [cli, 'init', config], {stdio: 'pipe'})).toThrow();
  });

  it('serves stdio, persists across processes and keeps speakers apart', async () => {
    const tom = await connect('--as', 'tom');
    expect((await tom.listTools()).tools.map(t => t.name).sort()).toEqual([
      'find_object', 'forget', 'get_context', 'list_memories', 'remember', 'report_event', 'report_placement', 'request_action', 'search_timeline',
    ]);
    // Two hosts on the same file at once.
    const lily = await connect('--as', 'lily');
    await tom.callTool({name: 'report_placement', arguments: {object: 'medicine', place: 'bathroom'}});
    expect(textOf(await lily.callTool({name: 'find_object', arguments: {query: 'medicine'}}))).toContain("can't share");
    await tom.close();
    const again = await connect('--as', 'tom');
    expect(textOf(await again.callTool({name: 'find_object', arguments: {query: 'medicine'}}))).toContain('Bathroom');
    const nobody = await connect();
    expect(textOf(await nobody.callTool({name: 'get_context', arguments: {}}))).toContain('not identified');
    await Promise.all([lily, again, nobody].map(c => c.close()));
    expect(statSync(join(dir, 'home.db')).mode & 0o077).toBe(0);
  }, 30_000);

  it('refuses an unknown member', () => {
    expect(() => execFileSync(process.execPath, [cli, 'stdio', '--config', config, '--as', 'ghost'], {stdio: 'pipe'})).toThrow(/unknown member/);
  });
});
