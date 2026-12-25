# Connector for coding agents

`delegation-agent.mjs` connects coding agents that don't work in a browser (Claude Code, Codex, Cursor, Windsurf, any
MCP client) to Delegation Skill. One file, Node 18 or later, no packages. The site serves it at `/agent.mjs`, and the
page `/app/coding-agents/` gives the install command:

```bash
curl -fsSL https://delegation-skill.vercel.app/agent.mjs -o /tmp/delegation-agent.mjs && node /tmp/delegation-agent.mjs init
```

`init` copies itself to `~/.delegation/`, signs in with a code (`/api/device/start` and `/poll`), sets up each agent it
finds, and reads the last 14 days of sessions (`--days N`). Restart the agents afterwards.

| Agent | Set up | Its work is read from |
|---|---|---|
| Claude Code | MCP server (`claude mcp add --scope user`, else `~/.claude.json`), `SessionEnd` and `Stop` hooks in `~/.claude/settings.json`, skill `~/.claude/skills/delegated-tasks` | `~/.claude/projects/*/*.jsonl` |
| Codex | `[mcp_servers.delegation]` in `~/.codex/config.toml` | `~/.codex/sessions/**/rollout-*.jsonl` |
| Cursor, Windsurf | `mcpServers.delegation` in `~/.cursor/mcp.json`, `~/.codeium/windsurf/mcp_config.json` | the `log_work` tool |

Files it changes are backed up once as `<file>.before-delegation`; `uninstall` takes its entries out again.

## Delegated tasks (MCP tools)

`my_tasks`, `accept_task`, `report_progress`, `finish_task` (summary and evidence: tests, build, commit, PR),
`log_work`, `my_velocity`. Reports go to `POST /api/observe` as text with `source: "agent"` and `work_method: "ai"`, so the
same judge and done rule apply as for the browser and the OS recorder.

## Agent velocity

Each session is split into stretches (a 15-minute pause or an hour ends one; a stretch is read once it has been quiet
for 15 minutes, or when Claude Code says the session ended). A stretch becomes a timeline:

```
L0 [+0] Session of Claude Code in shop-app (git repository)
L1 [+0] Asked: "The login page redirects forever after sign in. Fix it please."
L2 [+1] [Agent] Read and searched 2 times: "redirect", src/auth.ts
L3 [+3] [Agent] Edited src/auth.ts (+4 −2)
L4 [+4] [Agent] Ran `npm test` → failed: Tests: 2 failed, 40 passed
L5 [+6] [Agent] Ran `npm test` → ok: 42 passed in 3.1s
L6 [+8] [Agent] Committed "Fix login redirect loop"
```

Commits made in the repository during the stretch are added from `git log`. The timeline goes to
`POST /api/derive` with `source: "coding"`; the tasks it returns are saved to `arbitrary_tasks` with
`agent_seconds`, `active_seconds` (time writing prompts) and `method`, and count toward velocity like the extension's.
Without a model on the site, one task per stretch is made here from what was asked and how the checks ended.

What is sent: file names, line counts, commands (cut to 120 characters, anything that looks like a key removed) and how
they ended, commit messages, and prompts cut to 200 characters (`prompts off`: only their length). Never file contents.

```bash
node ~/.delegation/delegation-agent.mjs status
```
```bash
node ~/.delegation/delegation-agent.mjs sync --days 30
```
```bash
node ~/.delegation/delegation-agent.mjs exclude ~/work/secret-project
```
```bash
node ~/.delegation/delegation-agent.mjs pause
```
```bash
node ~/.delegation/delegation-agent.mjs uninstall
```

To train or test a task deriver on your own sessions (`ml/derive`), `export` writes the same timelines `sync` would
send to a local file instead. It sends nothing and needs no sign-in:

```bash
node ~/.delegation/delegation-agent.mjs export --days 30 --out timelines.jsonl
```

Settings with a fixed path to `node`: after changing Node versions, run `init` again.
