# Native companion — iPhone first

The separate Tauri application in `mobile/` reuses the React companion UI and the existing `companion-v1` gateway. It does not bundle the execution host, provider accounts, SQLite or agent CLIs. Desktop releases and their version remain unchanged.

## Connection and storage

1. Connect the PC and phone to the private tailnet.
2. On the PC, enable the companion and create a fresh invitation.
3. Paste the complete HTTPS pairing link into Council Companion, enter a device name and approve it on the PC.
4. Only the resulting device credential is persisted: iOS Keychain (`WhenUnlockedThisDeviceOnly`), Android Keystore AES/GCM. Pending invitations are memory-only; restart requires a fresh invitation.

The Rust bridge permits only companion operations, pins the HTTPS origin from the link, verifies certificates, denies redirects and bounds JSON/SSE. Cookies stay in native memory/storage, never JS/localStorage. No administrator bearer token is used. Native external HTTPS links open the system browser.

The shared phone UI can browse and `@`-select approved project files. `mobile_request` permits the companion `/files/list` and `/files/fingerprint` routes; the host persists selection fingerprints with the draft and validates supplied content hashes at job acceptance (metadata fallback above 16 MiB). Desktop/browser checks do not establish physical iPhone or Android rendering.

| Native command | Scope |
| --- | --- |
| `mobile_pair` | HTTPS invitation link + device name; pending approval remains in memory |
| `mobile_request` | Fixed companion REST allowlist; no arbitrary URLs/administrator routes |
| `mobile_events`, `mobile_stop` | Bounded event replay and cancellation by stream ID |
| `mobile_forget` | Remove this device's local stored connection, without claiming host-side revocation |
| `mobile_open_web` | HTTPS link through the system browser, outside the privileged webview |

**Disconnect** calls host logout/revocation while reachable. **Forget saved connection** is a local recovery action; remove the device in the PC panel as well if host-side revocation is needed. Neither action cancels accepted host work.

Closing/backgrounding the phone does not cancel host work. Foreground reconnect fetches a snapshot and resumes persisted events. Background push and continuous iOS background streaming are not implemented.

## Development and verification

From the repository root:

```sh
npm ci
npm run build:mobile
cargo test --locked --manifest-path src-tauri/Cargo.toml -p council-client
cargo check --locked --manifest-path mobile/src-tauri/Cargo.toml
node scripts/check-mobile-boundary.mjs
```

On macOS with Xcode and XcodeGen, from `mobile/`:

```sh
npm run tauri -- ios init --ci
npm run tauri -- ios build --debug --target aarch64-sim --ci
```

Intel runners use `--target x86_64`. The generated Xcode project is ignored; packaged web assets must be rebuilt first. `.github/workflows/mobile.yml` builds without distribution credentials, lets Xcode generate a local simulator identity and embedded simulated Keychain entitlements, and launches/captures the app. This is not an Apple distribution signature. It also runs `node scripts/ios-vault-tests.mjs` against an isolated XCTest host using the same `ConnectionVault.swift`: save/load/update/clear, protection attributes and corrupt-data rejection. The isolated XCTest host is also ad-hoc signed for its own test access group. Do not re-sign the simulator bundle with restricted iOS entitlements after linking: simulated entitlements belong in the executable, and Xcode handles that split. Check the actual CI result before claiming those tests passed. A desktop compile checks Rust/IPC shapes, not the Swift/Kotlin runtime. Simulator artifacts cannot be installed on an iPhone.

`node tests/native-companion-ui.mjs` uses the packaged frontend and mocked native IPC; it checks pairing, report/file views, native web dispatch, draft writes, reload, revocation and local forget. This is separate from Swift/Keychain execution and from the real-host browser tests. The first native alpha accepts a pasted pairing link; it has no built-in QR scanner yet.

The iOS smoke test polls screenshots for up to 90 seconds and uses a CI-only Swift/Vision helper to recognize the pairing heading and both form labels. Blank, status-bar-only, loading and incomplete frames fail. `node tests/ios-screen-check.mjs` exercises those cases and valid wrapped/case-varied text. CI retains screenshot/OCR evidence and bounded runtime diagnostics on render failure. Inspect the actual final screenshot when the gate passes. [Apple's text recognition API](https://developer.apple.com/documentation/vision/recognizing-text-in-images).

## Android debug build and emulator checks

The Android CI job uses JDK 21, Android SDK 37.0, NDK 28.2.13676358 and Rust `x86_64-linux-android`. Set `ANDROID_HOME` and `NDK_HOME` to the SDK and NDK directories before building locally. Build the web assets with `npm run build:mobile` from the repository root, then run these commands from `mobile/`. The generated Gradle project lives under `src-tauri/gen/android`.

```sh
npm run tauri -- android init --ci
npm run tauri -- android build --debug --apk --target x86_64 --ci
```

The CI job runs AndroidJUnit tests against the same `ConnectionVault` used by the app plugin. It checks encrypted storage, non-exportable key material, updates, deletion, damaged data, input size and the Android cleartext policy. The Android manifest uses a Network Security Configuration to preserve HTTPS-only platform behavior alongside Tauri's generated debug manifest. The native bridge also validates HTTPS origins independently. [Android manifest documentation](https://developer.android.com/guide/topics/manifest/application-element#usesCleartextTraffic)

The API 35 x86_64 emulator installs the built APK. `node scripts/android-smoke.mjs DEBUG_APK` requires the pairing heading and both form labels in the Companion app's visible UI hierarchy and captures the screen for inspection. The `android-emulator-evidence` CI artifact carries the debug APK, screen and instrumentation results. Run the workflow with `android_only=true` to repeat this check independently. Use the ABI-matched build for hardware validation.

On 2026-11-11, [Android CI passed](https://github.com/jwjp/agent-council/actions/runs/42943571897) on source `8f7ade1`. The debug APK contains the x86_64 library. The API 35 emulator launched the APK and rendered the pairing form. All four instrumentation cases passed against the shared Android vault in an isolated test application. The downloaded pairing screenshot and test results were inspected. [APK and emulator evidence](https://github.com/jwjp/agent-council/actions/runs/42943571897/artifacts/13822590515).

The same APK also passed local Pixel_10 emulator pairing over the PC's private Tailscale HTTPS route, cold restart with the saved connection and draft, offline draft sync and host revocation. The emulator reached the gateway through the PC's Tailscale connection. ARM64 hardware and Android VPN-client behavior remain separate checks. [Local evidence](verification.md#local-android-pairing-and-recovery).

A second local test submitted a fixture request through the Android composer. It verified the original request and independent review after cold restart, advanced host progress after an offline interval and the final Markdown report. The host persisted exactly one job and one final report. [Workflow evidence](verification.md#android-native-request-workflow).

## iOS verification

On 2026-11-10, source `5982dda` [passed the strengthened native workflow](https://github.com/jwjp/agent-council/actions/runs/42815119434): 22 frontend tests, pairing-screen gate controls, packaged/development mock IPC, native iOS build/install/launch, three actual Keychain tests with zero failures and an OCR-confirmed pairing form. Downloaded the successful artifact and visually inspected its actual iPhone 17 Pro Simulator screenshot. This follows a launch timeout and a PID-only rerun whose captured screen was blank; those are not rendered-UI passes. App/desktop versions and published Windows assets were not changed by the test-harness work. Actual native pairing to the owner's host and physical native-device behavior remain unverified. See [upgrade and render evidence](verification.md#cross-version-upgrade--2026-11-10).

Follow-up source `2aba999` (2026-11-07) passed [native CI](https://github.com/jwjp/agent-council/actions/runs/42240335830) under Node 22: 22 frontend tests, mobile build, packaged/development mock IPC, iOS build/install/launch and three actual Simulator Keychain tests with zero failures. Its initial pairing screenshot was inspected. Shared IME/keyboard-viewport regression cases passed 18 phone checks each in [Edge/WebKit CI](https://github.com/jwjp/agent-council/actions/runs/42240335833); those input/geometry events are synthetic, not physical iOS keyboard evidence. See [the device checklist](IPHONE_DEVICE_CHECK.md).

Source `f5f8115` passed [native CI](https://github.com/jwjp/agent-council/actions/runs/42220316056): 16 frontend tests, packaged/development mock-IPC flows, native iOS build, three actual Keychain XCTest cases, simulator install/launch and an inspected clean iPhone 17 Pro pairing screenshot. [Windows/macOS regression CI](https://github.com/jwjp/agent-council/actions/runs/42220316060) also passed. Artifact `ios-simulator-evidence` contains the simulator bundle, screenshot, launch/entitlement diagnostics and XCTest result.

The initial unsigned test host could not access Keychain. Post-link signing with restricted iOS entitlements then prevented app launch. Letting Xcode generate its simulator signature and embedded simulated entitlements resolved both; do not use `--no-sign` for these Keychain checks. Physical native pairing and lock/restore on hardware, built-in QR scanning, push and distribution remain open.

## Distribution boundary

Physical iPhone installation requires Apple provisioning/signing. TestFlight/App Store distribution requires Apple Developer Program enrollment and App Store Connect setup. Android hardware pairing and distribution signing are separate verification steps after the emulator checks.

Owner reported no Apple Developer Program membership on 2026-11-06. No paid enrollment is needed for the CI/simulator work. Until native distribution is prepared, the existing Safari HTTPS companion remains the usable iPhone route. No new Tailscale routes, account sign-ins or paid enrollments are configured by this work.

References: [Apple membership and free Personal Team limits](https://developer.apple.com/help/account/basics/about-your-developer-account), [Tauri iOS signing](https://v2.tauri.app/distribute/sign/ios/), [mobile plugins](https://v2.tauri.app/develop/plugins/develop-mobile/).
