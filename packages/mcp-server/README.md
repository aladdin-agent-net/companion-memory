# companion-memory-mcp

MCP server for [companion-memory](../../README.md): household memory for agents and robots. Works over stdio and Streamable HTTP, and stores everything in one local SQLite file. Needs Node 22.13+.

Installation and a first run are in the [main README](../../README.md#quick-start-mcp).

## Tools

| Tool | Purpose |
|---|---|
| `get_context` | Who is speaking, what they may know, and the rules to follow |
| `remember`, `list_memories`, `forget` | Facts about the speaker or the household |
| `find_object`, `report_placement` | Where things are |
| `search_timeline`, `report_event` | What happened, and when |
| `request_action` | `allow`, `confirm` or `deny` for an action. It does not perform the action. |

There is no tool to approve an action, change who is speaking, or edit members, places and safety tags. Those belong to people and to the config file.

## Home config

`companion-memory-mcp init` writes a sample. Main fields:

- `members`: `role` is `owner`, `adult`, `child`, `guest` or `caregiver`.
- `places`: rooms and furniture. Objects can only be reported at places listed here.
- `objects`: tag anything sensitive with `medication`, `allergen`, `hazardous`, `sharp`, `child_restricted`, `fragile`, `valuable` or `food`. Names such as "knife" or "pills" are tagged automatically when they first appear, but that only catches obvious words.
- `actions`: what your agent may ask for, for example `"water_plants": {"risk": "low"}`. Unlisted actions always need an adult's confirmation.
- `timezone`: an IANA name, so "today" follows daylight saving time.

The file is applied at every start. Removing a member revokes their access but keeps their stored data.

## One person, one host: stdio

`stdio --config home.json --as tom` treats everyone using that host as Tom. Leave out `--as` and the speaker is unidentified.

This is only as strong as the machine: an agent that can run shell commands as your user can also read the config and the database. For separation between people, use HTTP with the server under another user or on another machine.

## Several people or a shared robot: HTTP

Create tokens with `companion-memory-mcp token`. Give the token to the client and put its hash in the config:

```json
"clients": [
  {"id": "tom-laptop", "member": "tom", "tokenSha256": "<hash>"},
  {"id": "robot", "device": true, "tokenSha256": "<hash>", "deviceTokenSha256": "<another hash>", "speakerTtlSec": 60}
]
```

```bash
companion-memory-mcp http --config home.json --port 8787
```

Agents connect to `http://127.0.0.1:8787/mcp` with `Authorization: Bearer <token>`.

A shared device has two tokens. The agent gets the first. The second belongs to the device's perception process, which reports who is talking and what the sensors see:

```bash
curl -X POST http://127.0.0.1:8787/v1/speaker -H "Authorization: Bearer $DEVICE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"signals": [{"source": "voice", "memberId": "tom", "score": 0.9}, {"source": "face", "memberId": "tom", "score": 0.9}]}'

curl -X POST http://127.0.0.1:8787/v1/observations -H "Authorization: Bearer $DEVICE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type": "object_seen", "object": {"label": "Blue mug"}, "place": {"id": "kitchen"}, "confidence": 0.92}'
```

Keep the device token away from the agent: whoever holds it can decide who is speaking. An identification expires after `speakerTtlSec`; send `{"signals": []}` to clear it at once. Observation types are `object_seen`, `person_seen` and `activity`.

The server binds to loopback by default. To reach it from other machines, pass `--host` and `--allow-host <name>`, and put a TLS proxy in front.

## Skill

[`skills/household-steward`](skills/household-steward/SKILL.md) teaches an agent when to use each tool and how to handle `confirm` and `deny`. Copy the folder into your agent's skills directory. The server also serves it over MCP for clients that support skills. The skill guides the model; the access rules are enforced by the server either way.

## Tested with

Claude Code over stdio, and the official MCP TypeScript client over stdio and HTTP. Reports about other hosts are welcome.

## License

MIT
