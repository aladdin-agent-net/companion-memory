# companion-memory

<p align="center">
  <img src="docs/images/hero.png" alt="companion-memory: chat, speech, vision and robot task inputs flow into conversational and household memory, which produce speaker-scoped prompt context, location answers, timeline answers and allow / confirm / deny safety decisions" width="900">
</p>

A self-hosted **household memory for AI agents and robots**. It knows who is speaking, where things are and what happened at home, and it checks whether an action needs a person's confirmation.

It is not another general-purpose agent. Plug it into the one you already use through MCP, or build on the library.

| Package | Use it to |
|---|---|
| [`companion-memory-mcp`](packages/mcp-server) | Give an MCP-capable agent or a robot a household memory. Includes the `household-steward` skill. |
| [`companion-memory`](packages/memory) | Build your own companion, assistant or robot in TypeScript. No runtime dependencies. |

## Quick start (MCP)

Needs Node 22.13+. Not on the npm registry yet, so install the release tarball:

```bash
npm install -g https://github.com/aladdin-agent-net/companion-memory/releases/download/v0.3.0/companion-memory-mcp-0.3.0.tgz
companion-memory-mcp init home.json    # then edit members, places and objects
companion-memory-mcp check --config home.json
```

Add it to your agent. For Claude Code:

```bash
claude mcp add home -- companion-memory-mcp stdio --config /absolute/path/home.json --as tom
```

Other hosts take the same command in their MCP settings:

```json
{"mcpServers": {"home": {"command": "companion-memory-mcp", "args": ["stdio", "--config", "/absolute/path/home.json", "--as", "tom"]}}}
```

Then try "I put my medicine in the bathroom", and ask for it again with `--as lily`, the child in the sample config.

Shared robots, several people over HTTP, and the tool list are in the [MCP server README](packages/mcp-server/README.md).

## What makes it different

<p align="center">
  <img src="docs/images/gate.png" alt="Safety gate with three requests: the owner asking for a mug seen by camera is allowed; a child asking for medication is denied; the owner asking for his own medication, whose location he only told the robot, must confirm first" width="900">
</p>

- **Several people, one home.** Each member has private memory. Sensitive locations and events are hidden from children, guests and people it does not recognize.
- **The model cannot pick its identity.** The speaker comes from the client's token or the device's own recognition, never from a tool argument.
- **Memory is never permission.** Decisions use who asked, the object's safety tags, and how old and how direct the evidence is.

**Know the limit:** `request_action` decides, it does not enforce. If your agent can also call a device tool directly, it can skip the check. Enforcing it means routing those tools through a gateway, which is on the roadmap.

## Roadmap

- **Done (0.1):** conversational memory for characters, companions and assistants.
- **Done (0.2):** household memory: speaker fusion, locations, timeline, safety gate.
- **Done (0.3):** MCP server, agent skill, speaker-bound sessions.
- **Considering, depending on feedback:** a tool gateway that enforces decisions, with approvals and an audit log; a web interface; reminders; Home Assistant and ROS 2 examples; semantic retrieval.

Please open an issue if you would use one of these.

## Development

```bash
npm install
npm test            # builds, then runs both packages' tests
npm run typecheck
npm run example:home
```

## License

MIT
