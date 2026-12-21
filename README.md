# hipokamp: free, local long-term memory for Claude Code

**English** · [Polski](README.pl.md)

[![CI](https://github.com/lazniak/hipokamp/actions/workflows/ci.yml/badge.svg)](https://github.com/lazniak/hipokamp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-D1AE53)](LICENSE)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun%201.3%2B-141418)](https://bun.sh)
[![Protocol: MCP](https://img.shields.io/badge/protocol-MCP-141418)](https://modelcontextprotocol.io)

**hipokamp gives Claude Code persistent memory between sessions.** It records what happened in your coding sessions, finds the right notes later and puts them back into the conversation when they matter. Everything runs on your computer: no account, no cloud, no telemetry and no language model needed to save a note.

It also works as a local MCP memory server for **Codex, Gemini CLI, Cursor, OpenCode, Claude Desktop and Antigravity**, so your AI coding agents can share one memory. Coming from [claude-mem](https://github.com/thedotmack/claude-mem)? hipokamp imports its database, keeps the note numbers and exposes MCP tools with the same names.

![hipokamp dashboard: open tasks across projects, notes, sessions and worker status](docs/screenshots/dashboard-dark.png)

*All screenshots show made up demo data. Run `bun run demo` to see the same thing on your computer.*

## Contents

- [Why Claude Code needs a memory](#why-claude-code-needs-a-memory)
- [Features](#features)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Screenshots](#screenshots)
- [Supported AI coding agents](#supported-ai-coding-agents)
- [MCP tools](#mcp-tools)
- [Everyday commands](#everyday-commands)
- [Configuration](#configuration)
- [Privacy and security](#privacy-and-security)
- [hipokamp and claude-mem compared](#hipokamp-and-claude-mem-compared)
- [FAQ](#faq)
- [Documentation and development](#documentation-and-development)

## Why Claude Code needs a memory

A new coding session starts without the details of the last one. You explain again why the project uses SQLite, which fix already failed and what was left to do on Friday.

hipokamp keeps that knowledge and brings it back by itself:

- **"Why did we choose this?"** Decisions are saved with their reasons and come back when you touch the topic again.
- **"Haven't we fixed this bug before?"** The error, the cause and the fix are one search away, in any project.
- **"Where did I stop?"** Open to-do lists and recent sessions appear when a new session starts.
- **"What should I know about this file?"** Opening a file can bring up earlier notes about it, with a warning when the file has changed since.

The name comes from the hippocampus, the part of the brain that turns experiences into lasting memories. Here the experience is one turn of a conversation with your coding agent.

## Features

### Capture without an LLM

Hooks read the session transcript from the last saved position. Each turn becomes one note: the title and story come from the agent's final answer, the facts from its tool calls (files, commands, errors, decisions). It is a deterministic digest, so saving a note costs no tokens and does not depend on a model quota. If a hook is cut off, the background worker catches up from the transcript.

### Hybrid search: full text and vectors

BM25 full-text search (SQLite FTS5) and multilingual [bge-m3](https://huggingface.co/BAAI/bge-m3) embeddings run locally and are merged with Reciprocal Rank Fusion. Exact names, error messages and loosely described ideas all lead to the right note. No API key and no separate vector database server.

### Recall at the right moment

| When | What the agent gets | Default budget |
|---|---|---|
| Session start | open work, recent sessions, the most important notes | 1600 tokens |
| Each prompt | related notes, only when the match is confident | 350 tokens |
| File access | notes about that file, with a warning if it changed | 160 tokens |

### Ranking modelled on human memory

Notes used often and recently are easier to recall (ACT-R activation). Related files, concepts and tools strengthen each other through an entity graph. Notes that keep being injected but never help lose their place, and near repeats are filtered out before they use up the token budget.

### Sleep: automatic consolidation

When idle, the worker merges near duplicates, proposes replacing outdated decisions with newer ones, archives expired notes and cleans up. No LLM is involved, and merged or archived notes keep their numbers.

### Work lists across all projects

Agents save to-do lists and working state through MCP. You see them at the start of the next session and in one combined view in the browser, with filters by project and status.

### A viewer in your browser

Dashboard, live stream, search, sessions, projects, work lists, timeline and statistics. English and Polish, dark and light, desktop and phone layout. Forgetting a note is always reversible.

### Optional extras, off by default

- **Encrypted sync** between your own computers through a hub you host. The hub only sees ciphertext ([docs/SYNC.md](docs/SYNC.md), Polish).
- **Notifications** about new decisions and pitfalls: Windows toast, file, local webhook or your own command.
- **Local LLM consolidation** with Ollama, restricted to your own computer.
- **Markdown export** of decisions and pitfalls, for example to an Obsidian vault.

## Quick start

You need [Bun](https://bun.sh) 1.3 or newer and Claude Code with plugin support.

```bash
git clone https://github.com/lazniak/hipokamp.git
cd hipokamp
bun install
bun link
hipokamp install --dry-run
hipokamp install
hipokamp doctor
```

`--dry-run` shows every planned change without writing anything. `hipokamp install` registers the Claude Code plugin (hooks and MCP server), backs up your settings and connects the other agents it finds. Open a new session and memory is on.

**Just want to look around?** The demo runs on temporary, made up data and does not touch your own memory:

```bash
bun run demo
```

### Move from claude-mem

```bash
hipokamp import-claude-mem
hipokamp install --replace-claude-mem
```

The claude-mem database is only read and stays untouched. `hipokamp rollback` switches back at any time.

### Import your existing Claude Code history

```bash
hipokamp backfill
hipokamp embed --device cpu --dtype q8
```

`backfill` turns earlier transcripts from `~/.claude/projects` into notes. `embed` computes missing vectors; you can skip it, because the worker does the same in the background. On Windows with a GPU, `--device dml --dtype fp16` is much faster.

### Requirements in detail

| | |
|---|---|
| Windows 11 | in daily use |
| Linux | the test suite passes, not used daily yet |
| macOS | should work (POSIX paths and permissions are handled), not tested yet |
| Disk and network | the vector model is downloaded once from Hugging Face: about 600 MB (q8), plus about 1.1 GB if you use the GPU build (fp16) |
| GPU | optional, only speeds up bulk vector building |
| Go 1.25 | optional, `hipokamp install` uses it to build a faster native hook |

### Update

```bash
hipokamp update
```

Keep the plugin in a clean checkout and write code elsewhere: hooks and the MCP server run straight from the install folder.

## How it works

```mermaid
flowchart LR
  A["Claude Code and other agents"] -->|"hooks and transcripts"| B["Digest without an LLM"]
  B --> C["Mask secrets"]
  C --> D[("SQLite: notes, FTS5, vectors")]
  D --> E["Hybrid search and ranking"]
  E -->|"session start, prompt, file"| A
  E -->|"MCP tools"| A
  D <--> F["Sleep: merge and archive"]
  D --> G["Viewer on 127.0.0.1"]
```

1. **Record.** When a turn ends, a hook passes the new part of the transcript on. Secrets are masked before anything is stored.
2. **Index.** The note goes into SQLite with a full-text index, a local embedding and links to files, tools and concepts.
3. **Recall.** The ranking picks a few notes that fit the token budget. A weak match adds nothing to your prompt.
4. **Consolidate.** In quiet moments the worker tidies up, so the memory stays useful as it grows.

One background worker does the heavy lifting. Hooks have hard time limits and always exit with code 0, so a memory problem does not block your prompt. Formulas and measurements: [docs/ARCHITEKTURA.md](docs/ARCHITEKTURA.md) (Polish).

## Screenshots

### Live stream and hybrid search

| Notes appear as you work | Search by words or meaning |
|---|---|
| ![Live stream of Claude Code memory notes in the dark theme](docs/screenshots/stream-dark.png) | ![Searching coding session notes in the light theme](docs/screenshots/search-light.png) |

### Note details and session summary

| What happened, which files changed | One session from request to result |
|---|---|
| ![Memory note with narrative, facts and files](docs/screenshots/note-dark.png) | ![Coding session overview with summary and changed files](docs/screenshots/session-dark.png) |

### Work lists and statistics

| To-do lists from every project | What your memory holds |
|---|---|
| ![AI agent to-do lists across projects](docs/screenshots/work-light.png) | ![Statistics of notes, sessions and projects](docs/screenshots/stats-light.png) |

### On a phone-sized screen

<p>
  <img src="docs/screenshots/mobile-dashboard-dark.png" width="280" alt="hipokamp dashboard in a mobile layout, dark theme">
  <img src="docs/screenshots/mobile-stream-light.png" width="280" alt="hipokamp note stream in a mobile layout, light theme">
</p>

Open the viewer with your own data:

```bash
hipokamp open
```

## Supported AI coding agents

`hipokamp install` connects the agents present on your computer. Existing entries in their configuration files stay in place, and changed files are backed up first.

| Agent | Memory through MCP | Session capture | Automatic recall |
|---|---|---|---|
| Claude Code | yes | yes | session start, prompt, file |
| Codex | yes | yes | session start, prompt, changed file |
| Gemini CLI | yes | yes | session start, prompt, file |
| Cursor | yes | yes | session start, file |
| OpenCode | yes | yes | session start, prompt |
| Claude Desktop | yes | Cowork sessions | no |
| Antigravity | yes | no (closed format) | no |

Skip one with a flag such as `--no-cursor` or `--no-gemini`.

## MCP tools

hipokamp exposes 19 tools over the Model Context Protocol. The names and parameters shared with claude-mem are the same, so existing prompts and skills keep working. Results are compact Markdown.

| Tool | What it does |
|---|---|
| `search` | finds notes, sessions and prompts, with ids, dates, types and token cost |
| `timeline` | shows what happened around a note or a query |
| `get_observations` | returns full notes and warns when a referenced file has changed |
| `get_tool_uses` | returns the raw tool input and output behind a note |
| `remember` | saves a decision, pitfall or preference; a `key` lets a newer entry replace an older one |
| `forget` | archives a note, with undo |
| `work_state_read`, `work_state_write` | read and save to-do lists and working state |
| `session_start_context`, `important_workflow` | provide context and guidance for other clients |
| corpus tools | build and query named knowledge collections |
| `smart_search`, `smart_outline`, `smart_unfold` | navigate code by symbols, outline and function body |

You can simply ask your agent:

> What did we decide about storing sessions?
>
> Have we seen this EPERM error before?
>
> Remember: run the e2e suite before every pull request.

Does your client send every tool definition with each request? Set `"mcp": { "tools": "slim" }` to expose 4 tools instead of 19, at about a third of the definition tokens.

## Everyday commands

| Command | What it does |
|---|---|
| `hipokamp open` | opens the viewer |
| `hipokamp search "checkout bug"` | searches memory from the terminal |
| `hipokamp remember "text"` | saves a note by hand |
| `hipokamp context` | previews what a new session would receive |
| `hipokamp status` | shows the worker, database and vectors |
| `hipokamp doctor` | checks the whole installation |
| `hipokamp backup`, `hipokamp restore` | back up and restore the database |
| `hipokamp export-vault <folder>` | exports decisions and pitfalls as Markdown |
| `hipokamp rollback` | removes hipokamp from your agents and restores claude-mem if it was on before |

## Configuration

The defaults work without a config file. To change them, create `~/.hipokamp/config.json`:

```json
{
  "context": { "sessionStartBudget": 1600, "promptBudget": 350, "promptMinScore": 0.62 },
  "embed": { "device": "cpu", "dtype": "q8" },
  "mcp": { "tools": "slim" }
}
```

`hipokamp config --defaults` prints every option. `hipokamp recall-stats` suggests a prompt recall threshold based on your own history.

## Privacy and security

- **Your data stays local.** Notes live in SQLite under `~/.hipokamp`. In normal use the only outside connection is the one time model download from Hugging Face. `hipokamp update` contacts GitHub and the package registry when you run it. Optional sync sends client side encrypted entries to your own hub.
- **Secrets are masked before storage.** Detection works on known patterns, so for anything sensitive use `<private>...</private>`, which is skipped entirely. Tools listed in `capture.privateTools` are never stored.
- **Local access only.** The worker listens on 127.0.0.1, rejects foreign `Host` and `Origin` headers and authenticates hooks, the MCP server and the CLI.
- **The viewer is protected too.** `hipokamp open` uses a one time link that the browser exchanges for a cookie.
- **No telemetry, no account, no ads.**

Notes recalled into a conversation become part of the prompt your agent sends to its model provider, like any other context.

## hipokamp and claude-mem compared

| | claude-mem 13.29 | hipokamp |
|---|---|---|
| Saving a note | an LLM call on every turn | deterministic digest, no model, no cost |
| When the model quota runs out | nothing is saved | capture keeps working |
| Hook latency on Windows | median 1842 ms on PostToolUse, which runs asynchronously ([#3449](https://github.com/thedotmack/claude-mem/issues/3449)) | median 32 to 37 ms with the native hook, about 170 to 220 ms with the Bun hook (prompt, file, end of turn) |
| Background processes | chroma-mcp, uvx | one worker, no child processes |
| Search | Chroma (Python) or FTS5 only | FTS5 plus local bge-m3 vectors |
| Recall | session start, file read | session start, confident prompt matches, file read and edit |
| Telemetry | PostHog, on by default | none |
| Import of older sessions | none | `hipokamp backfill` |

State of October 2026. hipokamp was measured on Windows 11 with Bun 1.3.14 and a test database of 3000 notes; the claude-mem latency comes from the linked issue. The two were not measured on the same computer. Method: [docs/ARCHITEKTURA.md](docs/ARCHITEKTURA.md) (Polish).

## FAQ

### Does Claude Code remember previous sessions on its own?

Claude Code reads `CLAUDE.md` and its own memory files. hipokamp adds a searchable history of your sessions: what was asked, what changed, which errors appeared and what was decided. The two work side by side, and `hipokamp import-automemory` can bring those memory files into the same search.

### Is hipokamp really free?

Yes. The code is MIT licensed, and capture, search and consolidation run on your computer without a paid API. Recalled notes do use some of your agent's context, within the budgets shown above.

### Does it work offline?

Yes, once the vector model has been downloaded. Your coding agent may still need its own connection.

### Will it slow down my coding agent?

Hooks have hard time limits. With the native hook the median was 32 to 37 ms per prompt, file or finished turn, on a test database of 3000 notes. Building the context at session start took 0.7 to 0.9 seconds. If the worker does not answer in time, your prompt goes ahead without the extra context.

### Can Claude Code, Codex and Cursor share one memory?

Yes. They use the same local database, so a decision made in one agent can be found in another.

### Which languages does it understand?

The embedding model is multilingual. Full-text search has extra handling for Polish word endings and diacritics. The viewer is in English and Polish. CLI messages, labels inside notes and the detailed documentation are in Polish for now.

### How do I remove it?

`hipokamp rollback` removes hipokamp from Claude Code and the other agents, and turns claude-mem back on if you replaced it. Your notes stay in `~/.hipokamp` until you delete that folder.

## Documentation and development

- [Architecture, ranking and measurements](docs/ARCHITEKTURA.md) (Polish)
- [Migration from claude-mem](docs/MIGRACJA.md) (Polish)
- [Encrypted sync between computers](docs/SYNC.md) (Polish)
- [Full Polish README](README.pl.md)
- [Rules for contributors and coding agents](CLAUDE.md) (Polish)

Built with Bun, TypeScript, SQLite (FTS5, sqlite-vec), ONNX Runtime and the MCP SDK. Before a pull request:

```bash
bun run lint && bun run typecheck && bun test
```

Tests use temporary data folders and never touch your real memory or agent settings. Found a bug or have an idea? [Open an issue](https://github.com/lazniak/hipokamp/issues).

## License

MIT, see [LICENSE](LICENSE). © HEXART Sp. z o.o.

Text written with AI assistance.
