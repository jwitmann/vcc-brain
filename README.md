<p>
  <img src="docs/assets/banner.jpeg" alt="VCC Brain, the self-improving context engine for coding agents">
</p>

---

### VCC Brain: The self-improving context engine for coding agents

[![npm version](https://img.shields.io/npm/v/@jwitmann/vcc-brain-helper?color=8cdb9f)](https://www.npmjs.com/package/@jwitmann/vcc-brain-helper) [![Node.js 20+](https://img.shields.io/badge/Node.js-%3E%3D20-417e3f?logo=nodedotjs&logoColor=white)](https://nodejs.org/) [![BSD-3-Clause license](https://img.shields.io/badge/License-BSD--3--Clause-22C55E)](./LICENSE) [![CI](https://github.com/jwitmann/vcc-brain/actions/workflows/ci.yml/badge.svg)](https://github.com/jwitmann/vcc-brain/actions)

VCC Brain gives your agent a brain for documenting all its work. As the agent works, it automatically documents within this brain — specs, decisions, standards, research, lessons. Every new session starts knowing everything the last one learned.

#### Origin

Originally forked from [aerovato/operator-memory](https://github.com/aerovato/operator-memory); continued here as an independent line with context management (lossless trim, recall/search recovery), cache-aware preamble refresh, and the DeepSeek Harness adapter.

#### Features

- **Complete Context Engine** — Documentation, memory, indexes, and skills within a single integrated system.
- **Automatic Documentation** — Specs, decisions, research, and more are automatically documented by the agent.
- **Transparent Memory** — Memory is stored as Markdown documents you can read, update, and delete.
- **Sharable Knowledge** — Track documents with Git and share knowledge with your team.
- **Zero Infrastructure** — No background agents, no embeddings, no vector database, no model configuration.
- **Deterministic Compaction (Recommended)** — No-model-call compaction through the standalone VCC engine: transcript-preserving cuts with exact post-cut recall, stamped and tunable. Install the engine for your harness; it owns compaction. See [Pair VCC Brain with deterministic compaction](#pair-vcc-brain-with-deterministic-compaction-recommended).
- **Context Management (trim and summary shaping)** — Trim bulky tool output by token arithmetic into lossless omission notices and shape Brain-requested summaries so your rules survive them: summaries reference Brain paths instead of paraphrasing them. Off by default. On OpenCode without a standalone engine, `enabled: true` provides lossless TRIM and omission recovery (`vcc-brain-read_omitted`/`prune`), compaction trigger requests, prompt-shaped host summaries referencing Brain paths, and `vcc-brain-anchor` task orientation — per-session checkpoint recall belongs to `opencode-vcc-compaction`. When an external engine such as `opencode-vcc-compaction` is detected, the plugin automatically stands its compaction hook, `vcc-brain-anchor`, and pressure (ratio/hardCap) compaction requests down (warning toast) while keeping TRIM, omission recovery, `compactOnComplete` requests, cross-session recall, preamble, refresh, and brain updates on: exactly one provider owns compaction per session. [OpenCode](docs/harnesses/opencode-v2.md#context-management) · [DeepSeek](docs/harnesses/deepseek.md#context-management) · [Pi](docs/harnesses/pi.md#compaction).
- **Cache-Aware Preamble Refresh** — Re-render the preamble mid-session when the Brain changes, timed to cold prompt-cache moments so it costs nothing. [OpenCode](docs/harnesses/opencode-v2.md#preamble-refresh) · [DeepSeek](docs/harnesses/deepseek.md#preamble-refresh) · [Pi](docs/harnesses/pi.md#preamble-refresh).
- **Brain-Update Nudges** — A quiet reminder to record durable knowledge during long sessions; never an automatic writer. [OpenCode](docs/harnesses/opencode-v2.md#brain-updates) · [DeepSeek](docs/harnesses/deepseek.md#brain-updates) · [Pi](docs/harnesses/pi.md#brain-updates).
- **Per-Agent Preamble Policy** — Scope what each agent receives: per-agent switches for the memory context and the brain-update reminder, plus agent-specific guidance text or files. Absent, every agent receives today's preamble unchanged. [OpenCode](docs/harnesses/opencode-v2.md#per-agent-preamble-policy) · [DeepSeek](docs/harnesses/deepseek.md#per-agent-preamble-policy) · [Pi](docs/harnesses/pi.md#per-agent-preamble-policy).
- **Cross-Session Recall** — Search past sessions by keyword and restore full turns, scoped to the current project plus mutual peers (declare peers in `.vcc-brain/config.json`; sharing applies only where both sides list each other). The index is local-only with 30-day retention; title a session `[no-recall]` to opt out. [OpenCode](docs/harnesses/opencode-v2.md#cross-session-recall) · [DeepSeek](docs/harnesses/deepseek.md#cross-session-recall) · [Pi](docs/harnesses/pi.md#cross-session-recall).
- **Private by Default** — Machine-shaped secrets (API keys, tokens, private keys, connection URIs) are masked before anything reaches the model — preamble, recall and search results, cross-session excerpts, compaction checkpoints — while restores keep their structure with only values masked. Raw content stays on your disk; the agent never returns secret values. On by default and configurable per project (`redact: {enabled, preset, allows[]}`). See [Architecture](docs/architecture.md#secrets-never-leave-the-machine).

### Installation

#### Using npm (recommended)

VCC Brain is managed via the VCC Brain Helper, which also provides setup and agent instructions. Install the Helper with npm:

```sh
npm install --global @jwitmann/vcc-brain-helper
```

Or Bun:

```sh
bun add --global --minimum-release-age 0 @jwitmann/vcc-brain-helper@latest
```

`vcc-brain-helper --help` lists the user and agent commands.

Then install the VCC Brain adapter for your harness. Click each link for harness-specific information.

| Harness                                                      | Status                                             | Install                                |
| ------------------------------------------------------------ | -------------------------------------------------- | -------------------------------------- |
| [OpenCode](docs/harnesses/opencode-v2.md)                    | 🟢 Fully Supported (V2)                            | `vcc-brain-helper install opencode`    |
| [DeepSeek Harness](docs/harnesses/deepseek.md)               | 🟢 Fully Supported                                 | `vcc-brain-helper install deepseek`    |
| [Pi](docs/harnesses/pi.md)                                   | 🟢 Fully Supported                                 | `vcc-brain-helper install pi`          |
| [Claude Code (CLI + Desktop)](docs/harnesses/claude-code.md) | 🟡 Memory only — no compaction, recall, or status  | `vcc-brain-helper install claude-code` |
| [Codex (CLI + Desktop)](docs/harnesses/codex.md)             | 🟡 Memory only — no compaction, recall, or status  | `vcc-brain-helper install codex`       |

- Tier 1 (🟢) has full context-management hooks: memory, compaction/trim support, cross-session recall, and status. Deterministic no-model-call compaction comes from pairing the external engine (`opencode-vcc-compaction`, `dsh-compaction-vcc`, or `pi-tuck`, installed via `vcc-brain-helper install <harness> --with-vcc`); on OpenCode without that engine, Brain's built-in backstop is prompt-shaped host summaries plus TRIM; on Pi without `pi-tuck` it is safe idle triggers with prompt-shaped Brain-requested summaries plus TRIM and branch-history recall (with `pi-tuck` installed on Pi, TRIM and `compactOnComplete` stay on while `pi-tuck` owns cuts and checkpoint recall); on DSH, compaction always runs on the profile backend with no request-view trim (host `toolResultPruner` owns durable pruning, invoked by backends above pressure thresholds and optionally by Brain's off-by-default `pruneToolResults` below them), with `compactOnComplete` forcing idle `compactNow` cuts below backend thresholds and `ratio`/`hard-cap` pressure standing down to `dsh-compaction-vcc`'s own scheduling when VCC owns the backend.
- Tier 2 (🟡) injects memory plus the setup commands only — no deterministic compaction or cross-session recall (Codex and Claude Code have no status UI).

> **Note:** Tier 2 is not on a path to Tier 1. On Codex and Claude Code the ceiling is structural: compaction stays model-owned with no substitute seam, so deterministic compaction — the VCC proposition — cannot be built there; memory injection is all these adapters will ever do.

#### Direct harness installs (no Helper)

##### OpenCode

Requires `v2.x` (local install live-verified on `v2.4.5`):

```sh
opencode plugin add @jwitmann/vcc-brain-opencode-v2
```

Or declare it in `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@jwitmann/vcc-brain-opencode-v2"]
}
```

String and object forms can mix in one `plugins` array.

With options (all optional; per-project `.vcc-brain/config.json` overrides them):

```jsonc
// opencode.jsonc
{
  "plugins": [
    {
      "package": "@jwitmann/vcc-brain-opencode-v2",
      // All features are opt-in (off by default). Enable
      // contextManagement only where no other compaction engine runs
      // in the same session — alongside an engine, leave it disabled
      // (see docs/harnesses/opencode-v2.md).
      "options": { "vcc-brain": { "contextManagement": { "enabled": false, "ratio": 0.8 } } }
    }
  ]
}
```

From source instead: clone `https://github.com/jwitmann/vcc-brain`, build the plugin (`bun run build:opencode-v2`), and register the local path (`"package": "/abs/path/to/vcc-brain/packages/opencode-v2/dist"`) in the same object form.

##### DeepSeek Harness

Requires Node.js `^24.22.3` or `>=26.13.1`, DeepSeek Harness `>=0.3.0-rc.2 <0.5.0-0`.

Install into a profile with its native command:

```sh
dsh plugin --profile <profile-name> add @jwitmann/vcc-brain-deepseek
```

##### Pi

```sh
pi install npm:@jwitmann/vcc-brain-pi
```

#### Setup

Setup is a conversation with your agent. Run each command in a new conversation.

1. First time only: `/vcc-brain:user-init` — set up your global user partition.
2. In each new project: `/vcc-brain:project-init` — scaffold VCC Brain, migrate existing documents, and index the repo.
3. Start a new conversation and do normal work.

When starting cold on an existing project, expect a sparse brain at first; ask the agent to write the first specifications for the modules you work on. Once those documents exist, later sessions maintain them as part of ordinary work.

### Pair VCC Brain with deterministic compaction (Recommended)

Long sessions must compact, and a plain summarizer rewrites your rules in the process. VCC Brain relies on deterministic compaction for its best long-session results — install the engine for your harness alongside the Brain plugin. Confirm with the user first: the DeepSeek and Pi engines are maintained outside this project.

```sh
vcc-brain-helper install opencode --with-vcc
vcc-brain-helper install deepseek --with-vcc
vcc-brain-helper install pi --with-vcc
```

Without the flag, Helper installs the brain plugin only and reminds you the engine is missing; `--without-vcc` installs the brain plugin with no reminder. Or install the engine manually:

- On DeepSeek Harness, install the VCC engine alongside the VCC Brain plugin — without it, compaction falls back to the host's LLM summarizer:

```sh
dsh plugin --profile <profile-name> add dsh-compaction-vcc
```

- On OpenCode, install the VCC engine alongside the VCC Brain plugin — without it, OpenCode falls back to lossless TRIM, trigger and `compactOnComplete` compaction requests shaped into host LLM summaries, `vcc-brain-anchor`, and omission recovery — which works, but uses the host's LLM summarizer rather than VCC's no-model-call checkpoints:

```sh
opencode plugin add opencode-vcc-compaction
```

Our context management (`vcc-brain.contextManagement.enabled`) can stay off (default) or be enabled: the plugin detects `opencode-vcc-compaction` and stands its compaction hook, `vcc-brain-anchor`, and pressure (ratio/hardCap) compaction requests down automatically (warning toast), keeping TRIM, omission recovery, `compactOnComplete` requests, and cross-session recall on. Exactly one compaction provider owns each session.

- On Pi, pair VCC Brain with the third-party deterministic compactor [pi-tuck](https://github.com/galyavin/pi-tuck) — the same no-model-call idea (transcript-preserving cuts plus exact post-cut recall via `tuck_recall`), maintained outside this project. Coexistence is automatic and detected from `pi-tuck`'s runtime artifacts (its `tuck_recall` tool, package `source` or `tuck`/`tuck-incident` commands, with `pi-tuck.json` as a fallback marker): `pi-tuck` owns compaction cuts and pressure. When `contextManagement` is enabled (off by default), Brain keeps TRIM (skipping `pi-tuck` clip outputs and tiny outputs) and `compactOnComplete` (idle post-settle cut, yielding to cuts already run at run end) alongside `pi-tuck`, removes its `vcc-brain-recall`/`vcc-brain-search` tools from the active loadout (leaving `tuck_recall` as checkpoint recall) while keeping `vcc-brain-read_omitted` and cross-session recall on. Without `pi-tuck`, Brain's standalone Pi backstop provides TRIM and `vcc-brain-read_omitted`, branch-history `vcc-brain-recall`/`vcc-brain-search`, safe idle pressure and `compactOnComplete` triggers with `customInstructions` summary shaping on Brain-requested cuts, and no in-tree compiler override (see [Pi](docs/harnesses/pi.md#compaction)):

```sh
pi install npm:pi-tuck
```

<p align="center"><big><strong>New to VCC Brain? Read the <a href="docs/getting-started.md">Getting Started guide</a>.</strong></big></p>

### How VCC Brain Works

Agents excel in a single session but forget everything the moment it ends. Future sessions waste tokens re-gathering an incomplete context: re-exploring the codebase, re-learning the architecture, re-teaching decisions and corrections.

VCC Brain gives the agent a durable workspace of Markdown, kept in three places:

- `.vcc-brain/` — private project knowledge, stays on your machine
- `.vcc-brain-shared/` — project knowledge published with the repository
- `~/.vcc-brain/user/` — your personal rules and knowledge, used across projects

Every session runs the same loop:

1. **Consult** — the agent starts from your Brain: instructions, codebase index, specs, guides.
2. **Build** — the agent does normal development work, informed by that knowledge.
3. **Update** — the agent records what changed: new specs, decisions, standards, lessons.

When project truth changes, the agent updates the canonical file instead of adding a RAG database record. For more details, see [Architecture](docs/architecture.md).

<p>
  <img src="docs/assets/change-the-loop.png" alt="The memory-aware agentic loop: consult the brain, build, update the brain">
</p>

You can scope what each agent receives: on OpenCode, DeepSeek, and Pi, an optional `agents` block controls per agent whether it gets the memory context and the brain-update reminder, plus agent-specific guidance text or files. Agents without an entry — or with no `agents` block at all — receive today's preamble unchanged. See [OpenCode](docs/harnesses/opencode-v2.md#per-agent-preamble-policy), [DeepSeek](docs/harnesses/deepseek.md#per-agent-preamble-policy), [Pi](docs/harnesses/pi.md#per-agent-preamble-policy).

Secrets stay out of turns: API keys, tokens, private keys, and connection URIs are masked before anything reaches the model — in the preamble, recall and search results, cross-session excerpts, and compaction checkpoints — while restores keep their structure with only values masked. Raw content stays on your disk; the agent never returns secret values. Redaction is on by default and configurable per project. See [Architecture](docs/architecture.md#secrets-never-leave-the-machine).

### Everyday Workflow

1. Give the agent normal development work.
2. The agent automatically consults existing knowledge: index for navigating code, specs for module contracts, guides for third-party integration details.
3. The agent automatically updates existing knowledge: when project truth changes, the relevant documents are automatically updated.
4. The next session continues from the updated knowledge.

Sometimes agents hesitate to create, consolidate, or split documents. In that case, steer the agent towards making larger architectural decisions:

- "Write a spec for this feature before implementing it."
- "Record this research so we do not repeat the investigation."
- "These two documents overlap. Consolidate them."
- "This document is too large. Split it."
- "Promote this spec to Shared so the team receives it."

### Roadmap

**VCC Brain is under active development.** More features are on the way. Each will come with an explicit on/off switch in case you prefer the vanilla VCC Brain experience.

### VS Other Memory Plugins

Snippet capture, RAG retrieval, and context compression all fail the same way.

- [Read the comparison.](docs/comparison.md)

### Learn More

- [Getting Started](docs/getting-started.md) - onboarding and usage guide: how VCC Brain works, setup, daily use, directing the agent, and reviewing the Brain. Includes the command reference.
- [Architecture](docs/architecture.md) - how partitions, catalogs, indexes, and deterministic context loading work.
- [Harness docs](docs/harnesses/) - per-harness installation, verification, commands, updates, and troubleshooting.
- [Troubleshooting](docs/troubleshooting.md) - validation, repair, and update recovery.

### License

BSD 3-Clause. See [`LICENSE`](LICENSE).
