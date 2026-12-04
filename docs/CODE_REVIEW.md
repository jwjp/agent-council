# Code review findings — open risks

Read-only review by Claude Code on 2026-11-06 against `cd3b6c7` (`feat/native-companion`). Nothing was built or executed for this review. Line numbers refer to that commit and can drift; re-read the source before acting.

**Evidence labels.** *Verified* means the code path was read and confirmed directly. *Reported* means a delegated read-only pass found it and it was not independently re-checked; confirm before fixing. The remaining open observations have no reproducing test from this review. Subsequent companion regression evidence is noted under R9.

## How to use this file

- **Advisory only.** These are one reviewer's opinions for reference. They are not requirements, do not block other work and do not need to be resolved first. The owner decides if and when any item is addressed.
- When working in an area listed below, it is worth reading the related entries so a change does not make the risk worse.
- If an item is fixed, delete the entry (or mark it fixed with the commit). If an entry is wrong or obsolete, remove it with a one-line reason.
- Product decisions documented in [AGENTS.md](../AGENTS.md) (e.g. new-install all-agent full access) are not defects; they are listed only where they amplify another risk.

## Correctness and resource risks

Fixed on 2026-12-04 (uncommitted on `feat/native-companion`, after baseline `f02f7fd`), entries removed after re-reading the paths and adding regressions where noted:

- **R1** desktop SSE: `EventFrameReader` (`src/api.ts`) discards a frame over 1 MiB whether it arrives whole or split, reports its header id so the cursor moves past it, and payload ids must be safe integers. Vitest covers whole, 64 KiB-split, uneven-split and CRLF-boundary cases.
- **R3** CLI answers: `Parsed::append_answer`/`finish_answer` (`process.rs`) cap an answer at 1,000,000 bytes on a character boundary with a visible truncation marker, and copy only a bounded preview prefix (no per-line full clone). Unit-tested for Cursor/Grok streams.
- **R5** history: `/state` and phone snapshots return the newest 300 messages within about 3 MB plus `messages_omitted`; orchestration reads only the last 11 messages; job lookups use indexed, bounded queries instead of loading every job. Event retention: finished jobs beyond the newest 20 per project keep only usage/verdict/workflow/phase/delegation/error/done events, pruned in batches at startup and after each job. Unit-tested.
- **R6** blocking: admin and companion `state`/`settings`/`start` handlers run in `spawn_blocking`; launcher probes and attachment hashing now run before the job-registry lock, which is held only for admission and acceptance.
- **R8** usage probes: Codex `app-server` and Antigravity `/usage` probes run under `process::spawn_tree` (job object / process group), so timeouts kill descendants.
- **R9** desktop `/state` ordering: `App.tsx` applies only the newest-started snapshot request; settings saves advance the same sequence.
- **R11** runtime replacement: `connect()` first enables the old engine's maintenance mode, which atomically refuses new jobs when none is running, before stopping it; engines without the route fall back to the old snapshot check.

| # | Risk | Location | Failure scenario | Evidence |
|---|---|---|---|---|
| R4 | No schema version | `council-host/src/store.rs` | Schema is still `CREATE TABLE IF NOT EXISTS` without `user_version`. Rows are JSON `value` blobs, so added fields need no column migration, but a future table/index change has no versioned upgrade path. Event growth is now bounded by retention; messages and jobs are kept. | Verified 2026-12-04 |
| R7 | Antigravity and Cursor prompts are command-line arguments | `process.rs` `launch_args` | Grok now switches to `--prompt-file` above 8 KB (flag confirmed in local `grok --help`, no model call). Antigravity's stdin mode needs an NDJSON message format that was not verified. Installed Cursor Agent 2026.11.22 (`%LOCALAPPDATA%\cursor-agent`, resolved through `cursor-agent.cmd` to its bundled `node.exe`) documents no stdin or prompt-file input; its print mode reads only the argv prompt and exits with "No prompt provided for print mode" when it is empty (read from the installed bundle, no model call). An undocumented `--conversation-history-file` option exists but its format is unverified. Both still take argv: oversized prompts now fail early with a clear message instead of a spawn error, but cannot run. | Verified; real-CLI `--prompt-file` run not performed |

## Security and boundary observations

| # | Observation | Location | Note | Evidence |
|---|---|---|---|---|
| S2 | Vite dev bridge returns the bearer token to any local caller | `vite.config.ts` (~18-95) | While `npm run dev` runs, any local process (including another OS user's) can request the token from `127.0.0.1:1420`; same-user processes can already read `runtime.json`. Browser cross-origin and DNS-rebinding reads appear blocked. Dev-only; not changed. | Reported |
| S5 | Update digest is integrity, not authenticity | `updates.rs` (~69) | The SHA-256 comes from the same GitHub response as the asset; it detects corruption, not a compromised release. Signing remains the real fix (see [BUILD_AND_SIGNING.md](BUILD_AND_SIGNING.md)). | Reported |

Fixed on 2026-12-04: **S3** Markdown file links no longer carry a real `href` (only web links do); they open through the preview handler on click/Enter, and middle-click is suppressed. **S4** the admin bearer check uses a constant-time comparison (`server.rs` `same_secret`, unit-tested). `runtime.json` permissions on Windows still rely on `%LOCALAPPDATA%` ACLs.

Checked and found sound in an earlier pass: Markdown does not render raw HTML and blocks unsafe schemes; `files.rs` canonicalizes and checks roots (symlink-safe, with a possible canonicalize/open TOCTOU); companion cookies are HttpOnly/SameSite=Strict with exact Origin checks on mutations; desktop IME/Enter handling.

## Maintainability and test gaps

- `src/App.tsx` (~2,100 lines) holds the shell, conversation, agent panes, settings/team editor and update modal in one component with no store. The companion duplicates the event loop, draft persistence, focus trap and file preview; `api.ts` and `companion-transport.ts` each have an SSE parser.
- `engine.rs` `orchestrate` (~235 lines) mixes prompts, marker parsing (repeated three times) and stage control. Admin (`server.rs`) and companion handlers are near-copies. Adapter behavior is spread across string `match name` blocks rather than a per-adapter abstraction.
- No unit tests for `orchestrate`, cancellation, server auth, host-side companion endpoints, `subscribe` reconnect, `MarkdownContent` link handling or React components. UI e2e scripts run only on Windows; `tests/preview.mjs` is not in CI; there is no lint/format step and no check that `docs/openapi.json` and `docs/companion-openapi.json` match their generators.

## Suggested order (if the owner chooses to address them)

1. R4 (schema `user_version`) before any table or index shape change.
2. R7 for Antigravity/Cursor once a stdin or prompt-file mode is verified against the real CLIs.
3. The maintainability items as their areas are touched.
