// Windows standalone debug artifact gate: no Vite, isolated data/auth, no model calls.
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { join, resolve, delimiter } from "node:path";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import assert from "node:assert/strict";
import { runtimeRevision } from "../scripts/host-paths.mjs";

assert.equal(
  process.platform,
  "win32",
  "This gate verifies the Windows GUI artifact.",
);
const exe = resolve(
  process.argv.slice(2).find((arg) => !arg.startsWith("--")) ||
    "src-tauri/target/debug/AgentCouncil.exe",
);
const bytes = readFileSync(exe),
  pe = bytes.readUInt32LE(0x3c);
assert.equal(bytes.readUInt32LE(pe), 0x4550, "Expected a PE executable");
assert.equal(
  bytes.readUInt16LE(pe + 24 + 68),
  2,
  "Standalone debug app must use the Windows GUI subsystem (build with npm run build:debug).",
);
await new Promise((resolve, reject) => {
  const socket = createConnection({ host: "127.0.0.1", port: 1420 });
  socket.once("connect", () => {
    socket.destroy();
    reject(
      Error("Port 1420 is in use; this test requires Vite to be stopped."),
    );
  });
  socket.once("error", (error) =>
    error.code === "ECONNREFUSED" ? resolve() : reject(error),
  );
});
const root = mkdtempSync(join(tmpdir(), "council-debug-launch-"));
const data = join(root, "data"),
  project = join(root, "project"),
  bin = join(root, "bin");
for (const dir of [data, project, bin]) mkdirSync(dir);
writeFileSync(
  join(project, "README.md"),
  "# Standalone debug launch fixture\n",
);
writeFileSync(
  join(data, "settings.json"),
  JSON.stringify({
    folder: project,
    coder: "claude",
    reviewers: [],
    language: "English",
  }),
);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let gui, runtime;
try {
  const fixture = join(bin, "fixture.exe");
  const compile = spawnSync(
    "rustc",
    ["tests/fixture_agent.rs", "-o", fixture],
    { encoding: "utf8" },
  );
  assert.equal(compile.status, 0, compile.stderr);
  for (const name of [
    "claude",
    "codex",
    "grok",
    "agy",
    "gemini",
    "cursor-agent",
  ])
    copyFileSync(fixture, join(bin, `${name}.exe`));
  gui = spawn(exe, [], {
    env: {
      ...process.env,
      AGENT_COUNCIL_DATA: data,
      AGENT_COUNCIL_AUTH_HOME: root,
      CLAUDE_CONFIG_DIR: join(root, ".claude"),
      GROK_HOME: join(root, ".grok"),
      WEBVIEW2_USER_DATA_FOLDER: join(root, "webview"),
      PATH: bin + delimiter + process.env.PATH,
    },
    stdio: "ignore",
  });
  // The GUI shell starts no engine until its rendered frontend invokes bootstrap IPC.
  for (let i = 0; i < 300; i++) {
    if (existsSync(join(data, "runtime.json"))) {
      runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
      break;
    }
    if (gui.exitCode !== null)
      throw Error(`GUI exited before frontend bootstrap: ${gui.exitCode}`);
    await pause(100);
  }
  assert.ok(
    runtime,
    "Frontend never invoked native bootstrap with port 1420 closed.",
  );
  assert.equal(runtime.revision, runtimeRevision);
  assert.ok(
    existsSync(join(root, "webview")),
    "The test WebView must use its isolated profile.",
  );
  const response = await fetch(runtime.url + "/v1/state", {
    headers: { Authorization: "Bearer " + runtime.token },
  });
  assert.ok(response.ok);
  const state = await response.json();
  assert.equal(state.running_jobs, 0);
  assert.equal(state.settings.folder.toLowerCase(), project.toLowerCase());
  assert.equal(state.settings.execution_mode, "review");
  console.log(
    "PASS GUI subsystem, frontend bootstrap without Vite, isolated engine and current runtime revision",
  );
  if (process.argv.includes("--hold")) {
    console.log(
      JSON.stringify({
        testRoot: root,
        guiPid: gui.pid,
        runtimePid: runtime.pid,
      }),
    );
    for (
      let i = 0;
      i < 600 && !existsSync(join(root, "finish-inspection"));
      i++
    )
      await pause(200);
  }
} finally {
  if (gui && gui.exitCode === null) gui.kill();
  if (runtime) {
    try {
      process.kill(runtime.pid);
    } catch {}
  }
  await pause(500);
  assert.ok(
    resolve(root).startsWith(resolve(join(tmpdir(), "council-debug-launch-"))),
  );
  rmSync(root, {
    recursive: true,
    force: true,
    maxRetries: 15,
    retryDelay: 150,
  });
}
