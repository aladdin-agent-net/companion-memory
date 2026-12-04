import {DatabaseSync} from 'node:sqlite';
import {
  createHomeMemory,
  createHomeSession,
  createMemoryEngine,
  fromNodeSqlite,
  identifiedAs,
  resolveSpeaker,
  SqlHomeStore,
  SqlStore,
  UNKNOWN_SPEAKER,
  type HomeMemory,
  type HomeSession,
  type IdentitySignal,
  type Member,
  type SpeakerResolution,
} from 'companion-memory';
import {utcOffsetMinutes, type StewardConfig} from './config.js';

export type Steward = {
  config: StewardConfig;
  home(): HomeMemory;
  session(speaker: SpeakerResolution): HomeSession;
  /** A member named in the config, as an authenticated speaker. Throws if there is none. */
  member(memberId: string): SpeakerResolution;
  /** Fuse a device's recognition scores. Only members in the config count. */
  identify(signals: IdentitySignal[]): SpeakerResolution;
  now(): number;
  close(): void;
};

export async function openSteward(config: StewardConfig, options: {now?: () => number} = {}): Promise<Steward> {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const db = new DatabaseSync(config.database);
  // Several hosts may each start their own stdio server on the same file.
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA journal_mode = WAL');
  const driver = fromNodeSqlite(db);
  const store = new SqlHomeStore(driver, {now});
  const core = new SqlStore(driver, {now});
  await core.migrate();
  await store.migrate();
  const memory = createMemoryEngine({store: core, now});

  const home = () =>
    createHomeMemory({
      homeId: config.homeId,
      robotId: config.robotId,
      robotName: config.robotName,
      store,
      memory,
      now,
      utcOffsetMinutes: utcOffsetMinutes(config.timezone, new Date(now() * 1000)),
    });

  const setup = home();
  for (const m of config.members) await setup.upsertMember(m);
  // Parents first, whatever order the file uses.
  const pending = new Map(config.places.map(p => [p.id, p]));
  const known = new Set((await setup.listPlaces()).map(p => p.id));
  while (pending.size) {
    const ready = [...pending.values()].filter(p => !p.parentId || (known.has(p.parentId) && !pending.has(p.parentId)));
    if (!ready.length) throw new Error(`places with a missing or circular parent: ${[...pending.keys()].join(', ')}`);
    for (const {parentId, mapRef, ...p} of ready) {
      await setup.upsertPlace({...p, ...(parentId ? {parentId} : {}), ...(mapRef ? {mapRef} : {})});
      known.add(p.id);
      pending.delete(p.id);
    }
  }
  for (const {ownerId, ...o} of config.objects) await setup.upsertObject({...o, ...(ownerId ? {ownerId} : {})});

  const members: Member[] = config.members.map(m => ({...m, createdAt: 0, updatedAt: 0}));
  const actions = Object.fromEntries(
    Object.entries(config.actions).map(([name, {roles, ...rule}]) => [name, {...rule, ...(roles ? {roles} : {})}]),
  );

  return {
    config,
    home,
    session: speaker => createHomeSession({home: home(), speaker, actions, now}),
    member(memberId) {
      const m = members.find(x => x.id === memberId);
      if (!m) throw new Error(`unknown member "${memberId}"; the config has: ${members.map(x => x.id).join(', ')}`);
      return identifiedAs(m);
    },
    identify: signals => (signals.length ? resolveSpeaker(members, signals) : UNKNOWN_SPEAKER),
    now,
    close: () => db.close(),
  };
}
