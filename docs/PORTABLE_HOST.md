# Portable desktop host foundation

Implemented in source on 2026-11-06; no new application version or release has been published. This is the first cross-platform milestone, not completed mobile/remote support.

## Workspace boundaries

The Cargo workspace root remains `src-tauri/Cargo.toml`, so existing Tauri tooling and target paths continue to work.

| Package | Responsibility |
| --- | --- |
| `council-core` | Shared message/job/event/runtime wire types, version and runtime compatibility revision; serde only |
| `council-host` | Orchestration, SQLite, authenticated loopback HTTP/SSE, adapters, quotas, files, platform helpers and Windows updater; no GUI dependencies |
| `agent-council` | Tauri window/native commands, delegates host execution to the library |

The desktop executable still serves its own `--serve` mode, preserving portable EXE installation. The optional `CouncilHost` executable runs the same engine without linking the desktop webview. Vite prefers the headless debug host, then debug desktop, then release equivalents. They use the same data directory/lock and cannot run duplicate engines against it. Current source runtime revision **27** records shared requests and proposals in their matching secondary pane conversations; it retains revision-26 editable panes and separate-copy same-task integration, revision-24 synthesis roles and compact summaries. It retains revision-23 bounded CLI line reads and current-host reference caps. It retains Python environment hints, durable blocked/peer-stopped outcomes, guarded Grok weekly-zero quota and evidence-transfer A/B metadata with explicitly selected fresh-context jobs.

The portable-host foundation used runtime revision **3**. The [companion preview](MOBILE_COMPANION.md) uses **4**. The initial Claude profiles used **5**. Claude account discovery and sign-in preparation use **6**, and the desktop sign-in email and shell metadata use **7**. Revision **8** adds replay-safe login preparation. Revision **9** adds Codex profiles and account-specific usage refresh, and reads legacy `claude_profiles` settings into `agent_profiles`. Revision **10** activates the updated final report instructions when the desktop app replaces an older engine. Revision **11** adds persisted Git working-tree comparisons and the desktop changes route. Revision **12** adds engine-generated participation counts to new final reports. Revision **13** adds short-answer report metadata and non-Git folder comparisons. Revision **14** adds bounded project file browsing, per-job stage usage totals and narrower downstream evidence prompts. Revision **15** validates selected files on send, adds companion browsing and stage/cache/review metrics, and distributes reviewer excerpts across changed files. Revision **16** adds optional delegation plans, sequential worker tasks and lead integration before independent review. Revision **17** preserves drafts for removed project folders and reports project availability so the desktop can recover by choosing another existing folder. Revision **19** adds at most two independent delegated working copies, dependency-aware dispatch and baseline-checked plan-order application. Revision **21** supplies existing Python environment hints to delegated copies and preserves visible blocked/peer-stopped outcomes. Revision **22** adds guarded unified Grok weekly-zero usage normalization. Revision **23** activates bounded CLI line reads and current-host companion reference caps. Revision **24** clarifies synthesis-only discussion/report roles and removes repeated full-patch insertion from compact final reports. Bootstrap can replace an idle older engine and refuses to replace an engine on a newer revision. Use isolated data for rebuilt-engine tests. The stable v3.1.0 public release predates these source milestones.

Revision **25** introduced two desktop conversation threads. Revision **26** lets secondary panes implement in retained working copies and lets two or three distinct agents propose the same task in separate copies before main-agent integration. The desktop hides legacy execution modes; older API clients retain their configured workflow. The companion remains on `main`; working copies are not security isolation.

## Build and run

```text
# Headless host only: no Tauri/WebView dependency is built
cargo build --locked --manifest-path src-tauri/Cargo.toml -p council-host

# Browser UI with the local engine
npm run dev

# Full desktop workspace
npm run build
cargo build --workspace --locked --manifest-path src-tauri/Cargo.toml

# Shared/host unit tests and architectural boundary check
cargo test --workspace --locked --manifest-path src-tauri/Cargo.toml
node scripts/check-host-boundary.mjs
```

Run `src-tauri/target/debug/CouncilHost.exe` on Windows or `src-tauri/target/debug/CouncilHost` on macOS. No argument starts the host in the foreground; `--ensure-server` starts/reconnects in background and exits. `--serve` is also accepted. This host listens only on `127.0.0.1`; it does not print the bearer token.

`AGENT_COUNCIL_DATA` overrides the data directory for isolated tests. Default data locations:

- Windows: `%LOCALAPPDATA%\AgentCouncil` (existing data and project keys preserved).
- macOS: `~/Library/Application Support/AgentCouncil`.
- Linux: absolute `$XDG_DATA_HOME/AgentCouncil`, otherwise `~/.local/share/AgentCouncil`. Linux is a path/host-code target, not a packaged desktop release claim.

CLI lookup preserves inherited PATH priority. On Unix it also searches common user/Homebrew locations without running interactive shell startup scripts. Node installed only through an unexported version-manager setup can still require a configured PATH. Cursor's profile directory follows the host OS; protected Cursor credentials are still supported only by the Windows decryption path.

Windows continues to use kill-on-close Job Objects. Unix coding/review CLI children get their own process group; cancellation/error/completion drops that owned group. SIGTERM/Ctrl+C on a Unix host stops admission, cancels active work and gives tasks up to ten seconds to persist state before exit. Forced SIGKILL/crashes are not a guaranteed Unix descendant-cleanup mechanism. Jobs not finalized before a restart become interrupted as before. GUI closure alone does not stop the background host.

Unix host data directory and new runtime descriptor are created with user-private permissions. File previews preserve `file:///Users/...` absolute paths. Unix project keys retain path case, avoiding collisions on case-sensitive volumes. Non-Windows update installation fails before network/download work because the existing in-place updater handles a Windows portable EXE only.

## Verification and remaining gaps

`node tests/runtime.mjs` uses the desktop executable by default, with platform-correct executable suffix/PATH. Supply the headless executable path to verify it independently. Fixtures simulate all six adapters, inspect real loopback responses and verify descendant cancellation, host-stop cleanup, persistence, replay and file scopes. They do not exercise real provider accounts.

Windows local evidence: 20 Rust tests, 6 frontend tests, both debug executables' runtime integration and 18 browser UI checks passed. Windows and macOS full workspace compilation/unit tests and both runtime launchers passed in [the final CI run](https://github.com/jwjp/agent-council/actions/runs/42149482970) for source commit `dd5510a9c676238f789fce5a1743a45a5f0830b8`. Bootstrap regression checks cover matching-engine reuse and refusing to replace an incompatible engine with active work. Browser UI checks run only on Windows.

Still required before a supported Mac release: native GUI/IME/file-picker checks, real installed CLI/PATH combinations, Keychain/provider quota access where needed, lifecycle under sleep/update, Apple Silicon/Intel coverage appropriate to the release, and signing/notarization. No Mac installer is published. Phone pairing and a browser gateway are now implemented in the opt-in companion source; native mobile binaries, push and actual phone/Tailscale route verification remain open.
