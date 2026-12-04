#!/usr/bin/env node
import {copyFileSync, constants} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {loadSkills} from '@modelcontextprotocol/server/ext/skills/node';
import {serveStdio} from '@modelcontextprotocol/server/stdio';
import {UNKNOWN_SPEAKER} from 'companion-memory';
import {loadConfig, newToken} from './config.js';
import {createStewardServer} from './http.js';
import {buildServer, VERSION} from './server.js';
import {openSteward} from './service.js';

const HELP = `companion-memory-mcp ${VERSION}

  init [file]                     write a sample home config (default: home.json)
  check --config <file>           validate a config
  token                           create a client token and its hash for the config
  stdio --config <file> [--as <member id>]
                                  serve one local host. Without --as the speaker is unidentified.
  http  --config <file> [--port 8787] [--host 127.0.0.1] [--allow-host <name> ...]
                                  serve authenticated clients and devices. Binding beyond
                                  loopback needs --allow-host and should sit behind TLS.
`;

const asset = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

async function main() {
  const {values, positionals} = parseArgs({
    allowPositionals: true,
    options: {
      config: {type: 'string', short: 'c'},
      as: {type: 'string'},
      port: {type: 'string', default: '8787'},
      host: {type: 'string', default: '127.0.0.1'},
      'allow-host': {type: 'string', multiple: true},
      help: {type: 'boolean', short: 'h'},
      version: {type: 'boolean', short: 'v'},
    },
  });
  const command = positionals[0];
  if (values.version) return console.log(VERSION);
  if (values.help || !command) return console.log(HELP);

  // The database holds private data: readable by this user only.
  process.umask(0o077);
  const config = () => {
    if (!values.config) throw new Error('--config <file> is required');
    return loadConfig(values.config);
  };

  switch (command) {
    case 'init': {
      const file = positionals[1] ?? 'home.json';
      copyFileSync(asset('home.example.json'), file, constants.COPYFILE_EXCL);
      return console.log(`Wrote ${file}. Edit the members, places and objects, then run: companion-memory-mcp check --config ${file}`);
    }
    case 'check': {
      const c = config();
      (await openSteward({...c, database: ':memory:'})).close();
      return console.log(`OK: ${c.members.length} members, ${c.places.length} places, ${c.objects.length} objects, ${c.clients.length} clients`);
    }
    case 'token': {
      const t = newToken();
      return console.log(`token (give to the client, shown once): ${t.token}\nsha256 (put in the config):             ${t.sha256}`);
    }
    case 'stdio': {
      const steward = await openSteward(config());
      const speaker = values.as ? steward.member(values.as) : UNKNOWN_SPEAKER;
      const skills = await loadSkills(asset('skills'));
      const handle = serveStdio(() => buildServer(() => steward.session(speaker), skills));
      process.on('SIGINT', () => void handle.close());
      process.on('SIGTERM', () => void handle.close());
      return console.error(`companion-memory-mcp ${VERSION} on stdio, speaker: ${values.as ?? 'unidentified'}`);
    }
    case 'http': {
      const c = config();
      if (!c.clients.length) throw new Error('the config has no clients; create a token and add one');
      const port = Number(values.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be 0-65535');
      const loopback = ['127.0.0.1', '::1', 'localhost'].includes(values.host);
      const allowedHosts = values['allow-host'];
      if (!loopback && !allowedHosts?.length) throw new Error('binding beyond loopback needs --allow-host <name clients use>');
      const steward = await openSteward(c);
      const server = createStewardServer({steward, skills: await loadSkills(asset('skills')), ...(allowedHosts ? {allowedHosts} : {})});
      const stop = () => {
        server.close(() => steward.close());
        server.closeAllConnections();
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, values.host, resolve);
      });
      const address = server.address();
      return console.error(`companion-memory-mcp ${VERSION} on http://${values.host}:${typeof address === 'object' && address ? address.port : port}/mcp`);
    }
    default:
      throw new Error(`unknown command "${command}"\n\n${HELP}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
