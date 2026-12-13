# memory-condom

An append-only memory store for agent instructions. One terse fact per line, never rewritten in place.

The problem it solves is a billing and correctness problem at the same time:

- **Cache.** DeepSeek (and Anthropic, and OpenAI) cache on an **exact prefix**. A cache hit requires the request to match a cached prefix unit from token 0. Editing a heading, re-ordering a section, or inserting a fact at the top of `AGENTS.md` invalidates every token after the edit. Appending at the bottom leaves the entire previous prefix byte-identical, so it stays cached.
- **Tokens.** Prose instructions are re-read on every single turn. A table row, a bullet, a hard fact — each is one line, and only the lines that changed cost anything.
- **Correctness.** Free-form markdown drifts. A schema-checked store can be validated in one command: no duplicate ids, no over-long entries, no multi-line facts, no stale claims hiding in paragraph 40.

## Format

`AGENTS.jsonl` — canonical store, one JSON object per line, append-only:

```json
{"id":"m0001","ts":"2026-10-24","topic":"router","text":"unknown deepseek key -> 401, fallback only to free-ai","tags":["spend"]}
```

| field | required | rule |
| --- | --- | --- |
| `id` | yes | `m` + digits, unique, assigned by the tool |
| `ts` | no | `YYYY-MM-DD` |
| `topic` | yes | lowercase slug `[a-z0-9/._-]`, max 40 chars |
| `text` | yes | **one line**, max 400 chars, no newlines |
| `tags` | no | array of short strings |

Nothing is ever inserted in the middle. Corrections are appended as a new record and the stale one is removed by an explicit `prune`/edit pass — an occasional act, not part of the write path.

## Commands

```bash
memcondom add --topic router --text "one terse verified fact"   # append one record
memcondom edit --ref m0007 --text "corrected fact"              # append a correction
memcondom del --ref m0007 --reason "superseded"                 # append a tombstone
memcondom search "prefix cache" [--limit 10]                    # ranked recall
memcondom check [--file AGENTS.jsonl]                           # validate every line
memcondom render [--file AGENTS.jsonl] [--out AGENTS.md]        # deterministic markdown view
memcondom stats [--file AGENTS.jsonl]                           # record count, ~tokens, topics
memcondom import AGENTS.md --out AGENTS.jsonl --force           # one-time migration
memcondom merge --file AGENTS.jsonl                             # join importer fragments
memcondom prune --max 400 --file AGENTS.jsonl                   # archive the oldest, keep the newest
```

## MCP server

`bin/memcondom-mcp.js` speaks MCP over stdio with zero dependencies.

| tool | purpose |
| --- | --- |
| `write_memory` | append one terse verified fact (schema-enforced, bottom of file) |
| `edit_memory` | correct a fact by appending an edit record — history kept, prefix stable |
| `delete_memory` | forget a fact by appending a tombstone — the line stays for audit |
| `list_memories` | recent memories, optionally by topic |
| `search_memory` | ranked, field-weighted recall over every fact |
| `memory_stats` | live count, approximate tokens, topic histogram |
| `write_artifact` | long-form note to a `.md` file — **contents are never injected** |
| `list_artifacts` | artifacts so far: name, size, first line |
| `read_artifact` | read one artifact, paged by line |
| `grep_artifacts` | find which artifact mentions a phrase |

Store resolution: `$MEMCONDOM_FILE` → `./AGENTS.jsonl` → `~/.config/opencode/AGENTS.jsonl`.

```json
{"mcp": {"memory-condom": {"type": "local", "command": ["node", "/path/to/memory-condom/bin/memcondom-mcp.js"]}}}
```

### Configuration

Every knob has a working default, so an install needs no config file.

| variable | default | meaning |
| --- | --- | --- |
| `MEMCONDOM_FILE` | (see above) | the store to read and write |
| `MEMCONDOM_ARTIFACTS` | `<store>/artifacts` | directory for long-form artifacts |
| `MEMCONDOM_MAX_TOKENS` | `10000` | injected-memory token budget; a write that would exceed it is refused |
| `MEMCONDOM_MAX_TEXT` | `400` | max characters in one fact's `text` |
| `MEMCONDOM_MAX_TOPIC` | `40` | max characters in a topic |
| `MEMCONDOM_MAX_ID` | `12` | max characters in a fact id |
| `MEMCONDOM_MAX_TAG` | `20` | max characters in one tag |
| `MEMORY_WINDOW_TURNS` | `80` | turns unlocked after a compaction |
| `MEMCONDOM_ROOTS` | `AGENT` | comma-separated roots the guard scans; `AGENT` expands to the workspace roots |
| `MEMCONDOM_AGENT_ROOT` | — | one explicit workspace root for the guard |
| `MEMCONDOM_LEGACY_ROOT` | `/home/roni/Roni_workspace` | extra workspace root kept for installs where it lives outside `$HOME` |
| `MEMCONDOM_WORKSPACE` | `Roni_workspace` | workspace directory name the plugin uses to find the MCP binary |
| `MEMCONDOM_MCP` | `$HOME/<workspace>/memory-condom/dist/memcondom-mcp.js` | explicit path to the MCP binary |
| `MEMCONDOM_NODE` | `process.execPath` | node binary the plugin spawns |

## Artifacts — where the yapping goes

Anything that is not a durable fact — reasoning, drafts, tables, logs, plans — goes to `write_artifact`. It is written to `<store dir>/artifacts/YYYY-MM-DD-<slug>.md` and the tool returns only the filename, size and line count. The file is on disk, **never in the prompt**, and costs nothing until an agent explicitly reads it with `read_artifact` or locates it with `grep_artifacts`.

That is the progressive-disclosure trade: memory store for what the model must always know, artifacts for everything it may need once.

## Borrowed from where

| source | what was taken | what was dropped |
| --- | --- | --- |
| `@modelcontextprotocol/server-memory` (official) | tool surface: add / read / search / stats | whole-file graph re-serialisation, which invalidates the cache on every write |
| `engram` (SQLite + FTS5) | ranked full-text recall | native SQLite dependency and a second store to keep in sync |
| `mem0` | supersede and forget semantics | LLM extraction pipeline, vector DB, async add |
| `claude-mem` | progressive disclosure for long memory | automatic context injection of summaries |
| `AGENTS.md` standard | the injected file stays plain markdown and lives at the standard path | the requirement to hand-edit it |

## Why `AGENTS.md` is still the injected file

`AGENTS.md` is an open standard read automatically by OpenCode, Codex, Cursor, Jules and others. Injecting a `.json` instead would break that loader and every tool that looks for the standard filename. So the JSONL is canonical and `AGENTS.md` is **generated from it** — deterministic output in insertion order, which is the property the cache needs. Edit the store, run `render`, never hand-edit the markdown.

## The post-compaction memory window

Memory writes are gated: an agent may edit injected memory **only inside the 80-turn budget that opens when a compaction finishes** (owner, 2026-10-28). Before that it was a single edit per compaction, which was too tight for a stack that learns several things an hour.

- The window is a **turn budget, not an edit budget**. `write_memory` / `edit_memory` / `delete_memory` work any number of times while turns remain; each assistant turn spends one.
- `MEMORY_WINDOW_TURNS` overrides the default of 80.
- When the window opens the plugin injects `COMPACTION DONE — MEMORY UNLOCKED for the next 80 turns…` into the session, so the agent knows to write now.
- Outside the window the store answers `MEMORY_LOCKED`, and the note belongs in `state/artifacts/<name>.md`.
- **Artifacts are never gated.** `write_artifact` works at any time, window or not — that is what makes the lock survivable.

State lives in `state/memory_window.json` beside the store; `state/memory-window.log` records every open, edit, expiry and bypass revert.

## Invariants

1. Append only. New facts go at the bottom.
2. One fact per line. No paragraphs.
3. Deterministic render: same store in, same markdown out, byte for byte.
4. Pruning is explicit and rare, and it archives rather than deletes.
5. No dependencies. Node standard library only.

## Test

```bash
test/run.sh
```

## Source layout

The implementation is TypeScript in `src/`, compiled to CommonJS in `dist/`, so every existing
`require()` keeps working unchanged.

```bash
npm install       # typescript + @types/node, dev only — the runtime still has zero dependencies
npm run build     # tsc -> dist/
npm run typecheck # tsc --noEmit
```

`bin/memcondom.js`, `bin/memcondom-mcp.js`, `bin/artifacts.js` and `bin/lib/*.js` are executable
shims that load `dist/`; their paths are referenced by MCP configs and systemd units, so they must
not move. `dist/` is committed because there is no build step at runtime.

## Our stack

Built inside our own agent stack and recommended alongside it:

- [tool-call-compactor](https://github.com/ronisaguey-ux/tool-call-compactor) — one MCP entry point for the agent: grouped tools, budgeted results, a single config line.
- [token-condom](https://github.com/ronisaguey-ux/token-condom) — trims tool output (JSON, logs, tables) before it reaches the model.
- [commit-condom](https://github.com/ronisaguey-ux/commit-condom) — the pre-push gate these commits go through: file and line caps, conventional subjects, secret scan.

This project still runs standalone, but outside that stack you re-wire delivery, model fallback
and the commit gate yourself.
