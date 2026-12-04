# Changelog

Covers `companion-memory` and, from 0.3.0, `companion-memory-mcp`.

## 0.3.0

### Added
- `companion-memory-mcp`: an MCP server (stdio and Streamable HTTP) with nine household tools, a JSON home config, per-client tokens, and separate device tokens for shared robots and speakers.
- `household-steward` agent skill, also served over MCP.
- `createHomeSession`: a speaker-bound entry point for language models. Identity, safety tags and evidence are looked up, not accepted from the caller.
- `visibleEpisodes`, `isTrustedAdult`, `suggestSafetyTags`; `whereIs({objectId})`.

### Changed (privacy; may affect existing code)
- Unidentified speakers can no longer read household facts (`memoryAccessFor(...).householdRead` is `false`).
- `buildContext` filters recent events by speaker: none for guests and unidentified people; children do not see events about sensitive objects; conversations are visible only to their participants.
- Objects created automatically get safety tags from obvious words in their name (English and Chinese) and the category `unreviewed`.
- Fact and pin limits throw `MemoryError` (`limit_reached`, `invalid_input`) instead of `Error`.
- The repository is now an npm workspace; the library lives in `packages/memory`.

## 0.2.0

### Added
- Household / embodied memory via `createHomeMemory`:
  - speaker identification fusion (`identify`, `resolveSpeaker`) and access rules (`memoryAccessFor`);
  - place hierarchy, objects with safety tags, location belief with time decay, habitual locations (`whereIs`);
  - sensitive locations withheld from children, guests and unidentified speakers;
  - episodic timeline with local-time ranges and `lastTime`;
  - safety gate for actions that rely on memory (`checkAction`, `assessAction`);
  - observation ingest for vision, speech, presence and task events;
  - speaker-scoped prompt context (`buildContext`);
  - `forgetMember`, `prune`, `clearHome`.
- Stores: `InMemoryHomeStore`, `SqlHomeStore` (SQLite / D1).
- `MemoryError` with stable error codes; input validation on public APIs.
- Versioned migrations (`runMigrations`, `cm_schema_migrations` table).

### Changed
- `SqlStore.migrate()` now records applied migrations and returns their names. Databases created by 0.1.0 upgrade in place.

## 0.1.0

- Initial release: fact extraction, dedup, corrections, budgeted recall, relationship state, extraction gating, in-memory / SQLite / D1 stores.
