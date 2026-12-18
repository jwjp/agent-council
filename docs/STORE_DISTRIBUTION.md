# Microsoft Store distribution assessment

Updated 2026-12-16. Submission 4 is live with `AgentCouncil-Store-3.2.3.0-x64.msix` (the beta.6 EXE), confirmed in Partner Center and the public Store catalog; installing or updating to it was not checked. Earlier, on 2026-12-03, Partner Center reported Submission 3 updated and available on Microsoft Store, with `AgentCouncil-Store-3.2.2.0-x64.msix` as its only Windows desktop package. English/Korean beta.5 release notes were saved. This verifies publication in Partner Center; acquisition from a separate consumer account/device and the Store-signed downloaded payload were not checked. The earlier `3.2.1.0` test-flight update retained data and Korean language preference according to the owner; read-only inspection then confirmed `SignatureKind: Store`, `Status: Ok`, the same package family, and installed executable SHA-256 `63b8a773384a27ce5403222183f061566ab2cfdeb42d6d35a2dccf1f7f671d08`, matching beta.4. [Public Store listing](https://apps.microsoft.com/detail/9P6TSDW87WP3?hl=en-US&gl=US)

## Recommendation and costs

Evaluate **Store-hosted MSIX for stable releases**, retaining GitHub portable builds for development and early testing. The compatibility trial used the existing Tauri/React/Rust executable. Final channel selection depends on the remaining account, update and release checks below.

Microsoft's current onboarding makes Individual and Company registration free. Store MSIX signing is also free after certification; an independently purchased signing certificate is not required for this channel. This does not sign the separately distributed GitHub EXE/ZIP. Provider subscriptions/model usage remain separate costs. [Microsoft registration announcement](https://blogs.windows.com/windowsdeveloper/2026/05/07/publish-to-microsoft-store-as-a-company-now-with-free-registration-and-faster-onboarding/), [signing options](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options).

Store MSIX and Store-listed MSI/EXE are different routes. MSI/EXE submission still requires the publisher's trusted Authenticode signatures. Store installation avoids SmartScreen download prompts; this does not promise that UAC, enterprise policies or prompts from external CLI tools disappear. [Signing options](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options).

Unsigned binaries **can** acquire file-hash reputation; each changed version starts anew. Signed publisher identity can help reputation carry over, but cannot guarantee every future binary avoids warnings. EV signing no longer provides an automatic bypass. [Microsoft SmartScreen explanation](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation).

## Packaging route

The current `src-tauri/tauri.conf.json` targets NSIS. The Store candidate and compatibility trial use Windows SDK MakeAppx separately from Tauri's normal bundle step. [Tauri guide](https://v2.tauri.app/distribute/microsoft-store/), [Microsoft MakeAppx guide](https://learn.microsoft.com/en-us/windows/msix/package/create-app-package-with-makeappx-tool).

Desktop MSIX can run full-trust processes; it does not inherently require rewriting into UWP/AppContainer. Package files are read-only and filesystem behavior depends on manifest/runtime choices. Full trust here is a Windows application model, not administrator elevation or permission to change a user's selected agent policy. [Packaged desktop behavior](https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-behind-the-scenes).

## Store submission candidate

The [Store manifest](../packaging/windows/AppxManifest.xml) uses `JiwonMin.AgentCouncil`, `CN=A69309D0-F413-460B-82C0-81608F46D4F1` and `Jiwon Min`. The unpacked manifest's package family, read by the Windows Appx API, matches Partner Center's `JiwonMin.AgentCouncil_122269mbqjhdp`. The Store ID is `9P6TSDW87WP3`.

Run on Windows with the x64 SDK and Rust. Use a clean source revision and a fresh output directory.

```powershell
npm ci
npm run tauri -- build --no-bundle -- --locked
./scripts/build-store-msix.ps1 -Executable src-tauri/target/release/AgentCouncil.exe -OutputDirectory dist/store-3.2.0.0-20261111
```

The candidate uses package version `3.2.0.0` with the current `3.2.0-beta.3` app, targets Windows 11 x64 and starts the application directly. It uses the confirmed Store publisher and the Store version convention with a zero fourth component. There is no trial launcher, test identity marker, auth fixture or CLI bundled in the package. [Store package requirements](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-package-requirements).

The initial `AgentCouncil-Store-3.2.0.0-x64.msix` was validated and published. Store-signed installation and the subsequent `3.2.1.0` test-flight update are recorded above. The detailed certification report and local Windows App Certification Kit evidence remain open. [Upload MSIX packages](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/device-families) · [Candidate verification](verification.md#store-msix-submission-candidate--2026-11-11).

## Compatibility trial results

The initial unsigned x64 packages (`0.0.1.0` and `0.0.2.0`) wrapped the verified beta.3 EXE with a trial-only launcher. The distinct `AgentCouncil.CompatibilityTrial` family used its own `LocalState` for runtime, WebView2 and isolated auth. Both package versions contained the same application bytes and exercised package replacement and data retention. The manifest uses `packagedClassicApp`, `mediumIL`, `runFullTrust` and Microsoft's unsigned development identity suffix. [Unsigned MSIX testing](https://learn.microsoft.com/en-us/windows/msix/package/unsigned-package).

Run from the repository root in PowerShell with the x64 Windows SDK and Rust installed. Use a disposable Windows test environment with an elevated session for deployment.

```powershell
npm ci
npm run tauri -- build --debug --no-bundle
./scripts/build-msix-trial.ps1 -Executable src-tauri/target/debug/AgentCouncil.exe -OutputDirectory .runtime-test/msix-local
./tests/msix-trial.ps1 -PackageDirectory .runtime-test/msix-local
```

Source `49b327e` [passed the hosted trial](https://github.com/jwjp/agent-council/actions/runs/42971839499). Windows registered and launched the app via AppsFolder. Win32 process queries confirmed the registered identity for both GUI and `--serve`. All six CLI fixtures ran, including reads from the external project and reference directory and a fixture write to the project. Closing the GUI preserved an active job, reopening reused the engine, and cancellation stopped the fixture process tree. The idle package upgrade retained the selected project, draft, history and job state. Uninstall removed the package registration and preserved the external project. Downloaded both packages and confirmed their embedded EXE SHA-256 matched the verified beta.3 bytes. [Trial artifacts](https://github.com/jwjp/agent-council/actions/runs/42971839499/artifacts/13834045526).

The local Windows 11 non-elevated attempt failed with `0x80073D2B` when deployment encountered unsigned executable activation. The hosted elevated installation succeeded. The trial uses no local certificate import or Windows security setting changes. Provider login reuse was outside the isolated fixture check. Update while active, clean Windows 11 startup without developer tools and portable-to-Store data migration remain open. The later Store-delivered flight update is recorded above. [Detailed verification](verification.md#windows-msix-compatibility-trial--2026-11-11).

## Windows package data and updates

On 2026-12-17 this PC still had `JiwonMin.AgentCouncil_3.2.1.0_x64__122269mbqjhdp` (embedded app `3.2.0-beta.4`). The installed Store runtime had zero running jobs. A SQLite online backup passed `integrity_check` before any update attempt. Refreshing the `msstore` winget source and checking for an upgrade reported none; Microsoft Store's **Check for updates** listed two other apps and no Agent Council update. No package was replaced, and the reason the published `3.2.3.0` package is not offered to this installation/account is still unknown. Do not use an unsigned sideload or force reinstall to bypass Store servicing; compare the account's flight eligibility and the consumer catalog before another update attempt.

The current app reads the package family from Windows. Its default runtime directory is `%LOCALAPPDATA%\Packages\<PackageFamilyName>\LocalState\council`, and its WebView2 profile is in `LocalState\webview`. Portable installs still default to `%LOCALAPPDATA%\AgentCouncil`. Existing `AGENT_COUNCIL_DATA` overrides still take precedence for the runtime. Separate stores prevent the portable and packaged apps from sharing a background engine. Importing an existing portable history or settings requires an explicit migration, which remains future work. [Package-local data guidance](https://learn.microsoft.com/en-us/windows/msix/msix-troubleshooting-guide).

The update dialog uses the Windows package response and opens Microsoft Store's Updates and downloads page through a fixed native command. The host skips GitHub release checks for a packaged process. The portable install command rejects packaged processes before downloading anything. Provider login discovery continues to use the existing provider-specific paths. The trial launcher sets isolated auth and fixture PATH for tests. [Microsoft Store URI](https://learn.microsoft.com/en-us/windows/apps/develop/launch/launch-store-app).

The [current-source Windows MSIX run](https://github.com/jwjp/agent-council/actions/runs/42973478262) verified both actual package-local paths and the update API with the path overrides removed. The desktop browser test verified the dialog using the package response. [Verification details](verification.md#windows-package-state-and-updates--2026-11-11).

## Application-specific release checks

| Area / current source | Required evidence before submission |
| --- | --- |
| External CLIs — `process.rs` | Repeat with real installed adapters, including Node/Windows command shims and their PATH. Fixture discovery, execution, project/reference access and cancellation passed. |
| Existing sign-ins/usage — `quota.rs` | Test actual credential locations and quota probes under package identity, especially Cursor IDE database/DPAPI access. Keep secrets out of logs and frontend. Record signed-out states honestly. |
| Persistence — `platform.rs`, `store.rs` | Validate package-local state with the Store identity. An explicit portable-data import remains open. |
| Detached engine — `main.rs`, `server.rs` | Verify package updates and removal while a job is active. Trial `--serve` launch, GUI reopen and idle upgrade passed. |
| Updates — `updates.rs` | Verify Store delivery and its effect on active jobs under the final package identity. Package updates and the portable GitHub updater now use separate paths. |
| WebView2 / manifest / assets | The candidate manifest and package family were verified locally. Validate Evergreen WebView2 and startup of the Store-signed package on a clean Windows 11 machine. |

Store policies require external software dependencies to be disclosed at the start of the description. The listing draft identifies live generative AI, and the submission needs the matching product declaration. The certification draft includes CLI/account prerequisites, a test sequence and the capability justification. The privacy draft documents provider calls, automatic quota queries and local credential handling. Before submission, review how the current app obtains consent for third-party processing and confirm the developer's route for receiving and acting on reports of inappropriate AI output. [Store policies](https://learn.microsoft.com/en-us/windows/apps/publish/store-policies).

## Next steps

The owner's follow-up Store-build test completed file creation, four independent reviews and final reporting. Screenshots show one added `STORE_TEST.md` with the requested two lines in the non-Git comparison. The owner reports the results/diff remain after closing and reopening the app and subsequently confirmed the unsent Korean draft also remains, with a screenshot of the composer. These are GUI-reopen checks; draft retention across a package upgrade, a host/PC restart and active-job Store servicing remain separate checks.

1. Review the detailed certification report in Partner Center for product `9P6TSDW87WP3`. [MSIX certification process](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-certification-process).
2. Public Submission 4 (`3.2.3.0`) is published according to the 2026-12-16 Partner Center overview and public Store catalog. Verify acquisition and installed version outside an existing flight when an appropriate separate test account/device is available. Active-job servicing, draft/phone-pair retention across the Store update, a clean Windows installation and a fresh Gemini CLI request remain unverified.
3. Keep the [English/Korean listing](STORE_LISTING.md), [privacy policy](PRIVACY.md) and [certification notes](STORE_CERTIFICATION.md) available for the certification response or future updates. The last testing screenshot showed an empty Credentials section. Decide whether a later release should offer a portable-data import.
