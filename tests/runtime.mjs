import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  copyFileSync,
  existsSync,
  rmSync,
  chmodSync,
  statSync,
  rmdirSync,
} from "node:fs";
import { basename, dirname, join, resolve, delimiter } from "node:path";
import { exeSuffix, runtimeRevision } from "../scripts/host-paths.mjs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
function assertTaskCopy(path) {
  assert.ok(path);
  const actual = realpathSync.native(path);
  assert.equal(dirname(actual), realpathSync.native(tmpdir()));
  assert.match(basename(actual), /^agent-council-task-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/);
  assert.equal(basename(path), basename(actual));
}
const root = mkdtempSync(join(tmpdir(), "council-rust-test-")),
  bin = join(root, "bin"),
  project = join(root, "project"),
  data = join(root, "data");
mkdirSync(bin);
mkdirSync(project);
mkdirSync(data);
const exe = resolve(
  process.argv[2] || `src-tauri/target/debug/AgentCouncil${exeSuffix}`,
);
let daemon;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const turnMessages = (state) =>
  state.messages.slice(
    state.messages.map((m) => m.role).lastIndexOf("You") + 1,
  );
try {
  const compile = spawnSync(
    "rustc",
    ["tests/fixture_agent.rs", "-o", join(bin, "fixture" + exeSuffix)],
    { encoding: "utf8" },
  );
  assert.equal(compile.status, 0, compile.stderr);
  for (const name of [
    "claude",
    "codex",
    "grok",
    "agy",
    "agent",
    "cursor-agent",
    "gemini",
  ]) {
    const destination = join(bin, name + exeSuffix);
    copyFileSync(join(bin, "fixture" + exeSuffix), destination);
    if (process.platform !== "win32") chmodSync(destination, 0o700);
  }
  writeFileSync(
    join(bin, "agent-is-grok"),
    "generic command collision fixture",
  );
  writeFileSync(
    join(data, "settings.json"),
    JSON.stringify({
      folder: project,
      coder: "claude",
      reviewers: ["codex", "grok"],
      permissions: "all",
    }),
  );
  const env = {
    ...process.env,
    AGENT_COUNCIL_DATA: data,
    AGENT_COUNCIL_AUTH_HOME: root,
    GIT_CEILING_DIRECTORIES: root,
    CLAUDE_CONFIG_DIR: join(root, ".claude"),
    ANTHROPIC_API_KEY: "fixture-global-override",
    OPENAI_API_KEY: "fixture-global-override",
    GROK_HOME: join(root, ".grok"),
    PATH: bin + delimiter + process.env.PATH,
  };
  daemon = spawn(exe, ["--serve"], { env, windowsHide: true, stdio: "ignore" });
  for (let i = 0; i < 100 && !existsSync(join(data, "runtime.json")); i++)
    await pause(100);
  let runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  assert.equal(runtime.revision, runtimeRevision);
  assert.equal(new URL(runtime.url).hostname, "127.0.0.1");
  if (process.platform !== "win32") {
    assert.equal(
      statSync(join(data, "runtime.json")).mode & 0o077,
      0,
      "Runtime credentials must be private",
    );
  }
  const reused = spawnSync(exe, ["--ensure-server"], {
    env,
    windowsHide: true,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(
    reused.status,
    0,
    "Bootstrap must reconnect to the matching host",
  );
  assert.equal(
    JSON.parse(readFileSync(join(data, "runtime.json"), "utf8")).pid,
    runtime.pid,
    "Reconnection must not start a second host",
  );
  try {
    writeFileSync(
      join(data, "runtime.json"),
      JSON.stringify({ ...runtime, revision: runtimeRevision + 1 }),
    );
    const olderApp = spawnSync(exe, ["--ensure-server"], {
      env,
      windowsHide: true,
      timeout: 15000,
    });
    assert.equal(olderApp.status, 1);
    assert.equal(
      JSON.parse(readFileSync(join(data, "runtime.json"), "utf8")).pid,
      runtime.pid,
    );
  } finally {
    writeFileSync(join(data, "runtime.json"), JSON.stringify(runtime));
  }
  const request = async (
    path,
    body,
    method = body === undefined ? "GET" : "POST",
  ) => {
    const response = await fetch(runtime.url + "/v1" + path, {
      method,
      headers: {
        Authorization: "Bearer " + runtime.token,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value));
    if (path.startsWith("/claude/accounts")) {
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.doesNotMatch(JSON.stringify(value), /fixture-secret/);
    }
    return value;
  };
  assert.equal((await fetch(runtime.url + "/v1/state")).status, 401);
  assert.equal((await fetch(runtime.url + "/v1/claude/accounts")).status, 401);
  const scanned = await request("/claude/accounts");
  assert.equal(scanned.find((a) => a.name === "claude").status, "connected");
  assert.equal(
    scanned.find((a) => a.name === "claude").account_email,
    "default-fixture@example.invalid",
  );
  const prepareBody = { request_id: randomUUID() };
  const [prepared, repeated] = await Promise.all([
    request("/claude/accounts/prepare", prepareBody),
    request("/claude/accounts/prepare", prepareBody),
  ]);
  assert.deepEqual(repeated, prepared);
  assert.equal(prepared.status, "sign_in_required");
  assert.equal(
    prepared.login_shell,
    { win32: "powershell", darwin: "macos_terminal" }[process.platform] ??
      "posix_terminal",
  );
  if (process.platform === "win32")
    assert.match(prepared.login_command, /^\$env:CLAUDE_CONFIG_DIR/);
  else assert.match(prepared.login_command, /^\(unset ANTHROPIC_API_KEY/);
  assert.match(prepared.login_command, /claude auth login/);
  const accountFile = join(prepared.config_dir, "fixture-sign-in-data.json");
  writeFileSync(accountFile, "fixture only");
  const beforeLogin = await request("/claude/accounts/check", {
    config_dir: prepared.config_dir,
  });
  assert.equal(beforeLogin.status, "sign_in_required");
  assert.equal(beforeLogin.account_email, undefined);
  writeFileSync(join(prepared.config_dir, "fixture-signed-in"), "");
  const afterLogin = await request("/claude/accounts/check", {
    config_dir: prepared.config_dir,
  });
  assert.equal(afterLogin.status, "connected");
  assert.equal(afterLogin.account_email, "extra-fixture@example.invalid");
  assert.equal(afterLogin.name, prepared.name);
  const initial = await request("/state");
  assert.doesNotMatch(JSON.stringify(initial), /fixture@example\.invalid/);
  assert.ok(initial.agents.every((a) => a.installed));
  assert.equal(initial.messages.length, 0);
  await request(
    "/settings",
    { ...initial.settings, references: [root] },
    "PUT",
  );
  await assert.rejects(
    request("/files/read", { target: accountFile }),
    /Agent account folders are private/,
  );
  await request("/settings", initial.settings, "PUT");
  writeFileSync(join(project, "main.rs"), "first line\n// 한글 파일 내용\n");
  writeFileSync(join(root, "outside.txt"), "outside selected folders");
  const preview = await request("/files/read", { target: "main.rs:2" });
  assert.equal(preview.line, 2);
  assert.ok(preview.text.includes("한글 파일 내용"));
  assert.equal((await fetch(runtime.url + "/v1/files/list")).status, 401);
  const listing = await request("/files/list?query=main");
  assert.deepEqual(
    listing.entries.map((entry) => entry.path),
    ["main.rs"],
  );
  assert.equal(listing.truncated, false);
  const selectedFingerprint = (await request("/files/fingerprint", { path: "main.rs" })).fingerprint;
  assert.match(selectedFingerprint, /^sha256:/);
  await request("/draft", { folder: project, text: "Inspect @{main.rs}", attachments: [{ path: "main.rs", fingerprint: selectedFingerprint }] }, "PUT");
  assert.deepEqual((await request("/state")).draft_attachments, [{ path: "main.rs", fingerprint: selectedFingerprint }]);
  await assert.rejects(
    request("/jobs", {
      request: "Check @{../outside.txt}",
      request_id: "unsafe-attachment",
    }),
    /Invalid selected project file/,
  );
  const escapedFile = await fetch(runtime.url + "/v1/files/read", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + runtime.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ target: "../outside.txt" }),
  });
  assert.equal(escapedFile.status, 400);
  const invalid = await fetch(runtime.url + "/v1/settings", {
    method: "PUT",
    headers: {
      Authorization: "Bearer " + runtime.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ...initial.settings, coder: "unknown" }),
  });
  assert.equal(invalid.status, 400);
  const job = await request("/jobs", {
    request: "Inspect @{main.rs} in the fixture project.",
    request_id: "first",
    attachments: [
      { path: "main.rs", fingerprint: selectedFingerprint },
    ],
  });
  const duplicate = await request("/jobs", {
    request: "Inspect @{main.rs} in the fixture project.",
    request_id: "first",
  });
  assert.equal(job.id, duplicate.id);
  assert.deepEqual(job.files, ["main.rs"]);
  let state;
  for (let i = 0; i < 100; i++) {
    state = await request("/state");
    if (state.job.status !== "running") break;
    await pause(100);
  }
  assert.equal(state.job.status, "done");
  assert.equal(state.messages.filter((m) => m.role === "You").length, 1);
  assert.ok(state.messages.some((m) => m.role === "council"));
  assert.equal(state.messages.filter((m) => m.stage === "review").length, 2);
  assert.equal(
    state.messages.filter((m) => m.stage === "discussion").length,
    3,
  );
  assert.equal(state.usage.claude.input_tokens, 33);
  assert.equal(state.usage.codex.input_tokens, 20);
  assert.equal(state.usage.grok.input_tokens, 24);
  assert.deepEqual(
    Object.fromEntries(
      state.job_usage.map((row) => [
        `${row.agent}:${row.stage}`,
        row.input_tokens,
      ]),
    ),
    {
      "claude:work": 11,
      "codex:review": 10,
      "grok:review": 12,
      "claude:discussion": 11,
      "codex:discussion": 10,
      "grok:discussion": 12,
      "claude:report": 11,
    },
  );
  assert.ok(state.job_usage.every((row) => row.prompt_chars > 0));
  assert.equal(state.job_quality.review_pass, 0);
  const efficiency = await request(`/jobs/${job.id}/efficiency`);
  assert.deepEqual(efficiency.job.files, ["main.rs"]);
  assert.equal(efficiency.usage.length, state.job_usage.length);
  assert.deepEqual(efficiency.review_process, state.job_quality);
  const historyBefore = await request("/jobs/efficiency");
  assert.equal(historyBefore[0].id, job.id);
  assert.equal(historyBefore[0].assessment, null);
  assert.equal(historyBefore[0].request_hash.length, 64);
  await request(`/jobs/${job.id}/assessment`, { result: "pass" }, "PUT");
  assert.equal((await request("/jobs/efficiency"))[0].assessment.result, "pass");
  await assert.rejects(request(`/jobs/${job.id}/assessment`, { result: "perfect" }, "PUT"), /Invalid assessment/);
  writeFileSync(join(project, "main.rs"), "first line\n// 한글 다른 내용\n");
  await assert.rejects(
    request("/jobs", {
      request: "Inspect @{main.rs}",
      request_id: "stale-attachment",
      attachments: [
        { path: "main.rs", fingerprint: selectedFingerprint },
      ],
    }),
    /Selected project file changed/,
  );
  writeFileSync(join(project, "main.rs"), "first line\n// 한글 파일 내용\n");
  await request("/jobs", {
    request: "SMOOTH_PROGRESS",
    request_id: "smooth-progress",
  });
  for (let i = 0; i < 100; i++) {
    state = await request("/state");
    if (
      turnMessages(state).some(
        (m) => m.role === "codex" && m.stage === "review",
      ) &&
      existsSync(join(project, "slow-review-started.txt"))
    )
      break;
    await pause(100);
  }
  assert.equal(
    state.job.status,
    "running",
    "Fast review must be published before the slow peer finishes",
  );
  assert.ok(
    turnMessages(state).some((m) => m.role === "codex" && m.stage === "review"),
  );
  assert.ok(
    !turnMessages(state).some((m) => m.role === "grok" && m.stage === "review"),
  );
  writeFileSync(join(project, "release-slow-review.txt"), "continue");
  for (let i = 0; i < 100; i++) {
    state = await request("/state");
    if (state.job.status !== "running") break;
    await pause(100);
  }
  assert.equal(state.job.status, "done");
  const reviews = state.activity.filter(
    (e) => e.kind === "phase" && e.text === "Done" && e.stage === "review",
  );
  const discussion = state.activity.find(
    (e) => e.kind === "workflow" && e.stage === "discussion",
  );
  assert.equal(reviews.length, 2);
  assert.ok(
    discussion.id > Math.max(...reviews.map((e) => e.id)),
    "Discussion starts only after initial reviews complete",
  );
  await request("/jobs", {
    request: "ASK_FOR_DIRECTION",
    request_id: "clarification",
  });
  for (let i = 0; i < 100; i++) {
    state = await request("/state");
    if (state.job.status !== "running") break;
    await pause(100);
  }
  assert.equal(state.job.status, "done");
  assert.equal(
    state.activity.filter((e) => e.kind === "workflow").at(-1).stage,
    "question",
  );
  assert.ok(!state.activity.some((e) => e.stage === "review"));
  const noGitChanges = await request(`/jobs/${state.job.id}/changes`);
  assert.deepEqual(noGitChanges, {
    available: true,
    source: "folder",
    skipped: 0,
    files: [],
  });
  mkdirSync(join(project, "node_modules"));
  const references = join(project, "references");
  mkdirSync(references);
  await request(
    "/settings",
    { ...initial.settings, references: [references] },
    "PUT",
  );
  writeFileSync(
    join(project, "fixture-implementation.txt"),
    "before this run\n",
  );
  writeFileSync(join(project, "removed-by-run.txt"), "previous file\n");
  await request("/jobs", {
    request: "IMPLEMENT_REVIEW_FIX CHECK_FOLDER_CHANGES",
    request_id: "folder-changes",
  });
  for (let i = 0; i < 100; i++) {
    state = await request("/state");
    if (state.job.status !== "running") break;
    await pause(100);
  }
  assert.equal(state.job.status, "done");
  const folderChangesPath = `/jobs/${state.job.id}/changes`;
  const folderChanges = await request(folderChangesPath);
  assert.equal(folderChanges.source, "folder");
  assert.deepEqual(
    folderChanges.files.map(({ path, kind }) => ({ path, kind })),
    [
      { path: "created-by-run.txt", kind: "added" },
      { path: "fixture-implementation.txt", kind: "modified" },
      { path: "removed-by-run.txt", kind: "deleted" },
    ],
  );
  assert.match(folderChanges.files[1].patch, /^\+corrected$/m);
  assert.ok(!existsSync(join(project, ".git")));
  writeFileSync(join(project, "evidence-target.txt"), "old line\n");
  const evidenceJob = await request("/jobs", { request: "EVIDENCE_RANGE", request_id: "evidence-range" });
  for (let i = 0; i < 100; i++) {
    state = await request("/state");
    if (state.job?.id === evidenceJob.id && state.job.status !== "running") break;
    await pause(100);
  }
  assert.equal(state.job.status, "done");
  assert.ok(state.messages.some((message) => message.stage === "review" && message.text.includes("Checked evidence-target.txt:2")));
  assert.ok(state.activity.some((event) => event.kind === "evidence_request"));
  assert.ok(state.job_usage.some((row) => row.agent === "codex" && row.stage === "review" && row.input_tokens >= 20));
  rmSync(join(project, "evidence-target.txt"));
  const measurementBaseline = "before\n".repeat(250);
  const measured = [];
  for (const mode of ["repeat", "compact"]) {
    writeFileSync(join(project, "measure.txt"), measurementBaseline);
    const accepted = await request("/jobs", { request: "MEASURE_EVIDENCE", request_id: `measure-${mode}`, evidence_mode: mode, fresh_context: true });
    for (let i = 0; i < 100; i++) {
      state = await request("/state");
      if (state.job?.id === accepted.id && state.job.status !== "running") break;
      await pause(100);
    }
    assert.equal(state.job.status, "done");
    const details = await request(`/jobs/${accepted.id}/efficiency`);
    assert.equal(details.job.evidence_mode, mode);
    assert.equal(details.job.fresh_context, true);
    assert.equal(details.job.baseline_skipped, 0);
    assert.match(details.job.baseline_hash, /^[a-f0-9]{64}$/);
    measured.push(details);
  }
  assert.equal(measured[0].job.baseline_hash, measured[1].job.baseline_hash);
  assert.equal(measured[0].job.setup_hash, measured[1].job.setup_hash);
  const discussionChars = (entry) => entry.usage.filter((row) => row.stage === "discussion").reduce((sum, row) => sum + row.prompt_chars, 0);
  assert.ok(discussionChars(measured[0]) > discussionChars(measured[1]) + 1000);
  const reportChars = (entry) => entry.usage.filter((row) => row.stage === "report").reduce((sum, row) => sum + row.prompt_chars, 0);
  assert.ok(reportChars(measured[0]) > reportChars(measured[1]) + 1000);
  const measuredList = await request("/jobs/efficiency");
  assert.deepEqual(measuredList.slice(0, 2).map((entry) => entry.evidence_mode), ["compact", "repeat"]);
  assert.equal(measuredList[0].baseline_hash, measuredList[1].baseline_hash);
  rmSync(join(project, "measure.txt"));
  for (const file of [
    "created-by-run.txt",
    ".env",
    "auth.json",
    "node_modules/generated.js",
    "references/notes.md",
  ]) {
    rmSync(join(project, file));
  }
  await request("/settings", initial.settings, "PUT");
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: project, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  writeFileSync(join(project, ".gitignore"), "*.log\n");
  writeFileSync(
    join(project, "fixture-implementation.txt"),
    "staged baseline\n",
  );
  writeFileSync(join(project, "untouched-dirty.txt"), "staged other file\n");
  writeFileSync(join(project, "removed-by-run.txt"), "previous file\n");
  git(
    "add",
    "--",
    "fixture-implementation.txt",
    "untouched-dirty.txt",
    "removed-by-run.txt",
  );
  writeFileSync(
    join(project, "fixture-implementation.txt"),
    "before this run\n",
  );
  writeFileSync(
    join(project, "untouched-dirty.txt"),
    "pre-existing dirty change\n",
  );
  const indexBefore = readFileSync(join(project, ".git", "index"));
  await request("/jobs", {
    request: "IMPLEMENT_REVIEW_FIX FAIL_GROK_REVIEW CHECK_FILE_CHANGES",
    request_id: "failed-peer",
  });
  for (let i = 0; i < 100; i++) {
    state = await request("/state");
    if (state.job.status !== "running") break;
    await pause(100);
  }
  assert.equal(state.job.status, "done");
  const changesPath = `/jobs/${state.job.id}/changes`;
  assert.ok(
    turnMessages(state)
      .find((m) => m.stage === "report")
      .text.startsWith(
        "**Lead** 1/1 responded · **Individual review** 1/2 responded\n\n",
      ),
  );
  const recordedChanges = await request(changesPath);
  assert.equal(recordedChanges.available, true);
  assert.equal(recordedChanges.source, "git");
  assert.deepEqual(
    recordedChanges.files.map(({ path, kind }) => ({ path, kind })),
    [
      { path: "created-by-run.txt", kind: "added" },
      { path: "fixture-implementation.txt", kind: "modified" },
      { path: "removed-by-run.txt", kind: "deleted" },
    ],
  );
  assert.match(recordedChanges.files[0].patch, /^\+new file$/m);
  assert.match(recordedChanges.files[1].patch, /^-before this run$/m);
  assert.match(recordedChanges.files[1].patch, /^\+corrected$/m);
  assert.ok(!recordedChanges.files[1].patch.includes("staged baseline"));
  assert.match(recordedChanges.files[2].patch, /^-previous file$/m);
  assert.deepEqual(readFileSync(join(project, ".git", "index")), indexBefore);
  assert.ok(
    state.activity.some(
      (e) => e.kind === "workflow" && e.stage === "verification",
    ),
  );
  assert.ok(
    !state.activity.some(
      (e) =>
        e.agent === "grok" &&
        ["verification", "discussion", "report"].includes(e.stage),
    ),
    "Failed reviewers must not be retried in later stages",
  );
  const delegationSettings = {
    ...initial.settings,
    execution_mode: "delegate",
    coder: "claude",
    workers: ["grok", "codex"],
    reviewers: ["agent"],
    permissions: "coder",
  };
  await request("/settings", delegationSettings, "PUT");
  async function delegatedRun(requestText, extra = {}) {
    await request("/jobs", { request: requestText, request_id: requestText, ...extra });
    for (let i = 0; i < 200; i++) {
      state = await request("/state");
      if (state.job.status !== "running") break;
      await pause(50);
    }
    return state;
  }
  writeFileSync(join(project, "README.md"), "Original README\n");
  await delegatedRun("DELEGATE_SUCCESS");
  assert.equal(state.job.status, "done");
  assert.match(
    readFileSync(join(project, "README.md"), "utf8"),
    /Updated by Grok/,
  );
  assert.match(
    readFileSync(join(project, "WORKER_TEST.md"), "utf8"),
    /Verified by Codex/,
  );
  assert.ok(
    state.activity.some(
      (e) => e.kind === "delegation_plan" && e.data.tasks.length === 2,
    ),
  );
  const dispatched = state.activity.filter(
    (e) => e.kind === "phase" && e.text === "Working" && e.stage.startsWith("delegate:"),
  );
  assert.deepEqual(
    dispatched.map((e) => [e.agent]),
    [["grok"], ["codex"]],
  );
  assert.deepEqual(
    state.activity
      .filter((e) => e.kind === "workflow" && e.stage === "review")
      .map((e) => e.data.participants),
    [["agent"]],
  );
  assert.ok(state.job_usage.some((row) => row.stage === "plan"));
  assert.ok(state.job_usage.some((row) => row.stage === "integration"));
  const delegatedJob = state.job.id;
  rmSync(join(project, "WORKER_TEST.md"));
  const originalReadme = readFileSync(join(project, "README.md"), "utf8");
  for (const name of [
    "DELEGATE_ANSWER",
    "DELEGATE_QUESTION",
    "DELEGATE_INVALID",
    "DELEGATE_UNKNOWN",
    "DELEGATE_FAIL",
    "DELEGATE_BLOCKED",
    "DELEGATE_DIRECT",
  ]) {
    await delegatedRun(name);
    assert.equal(
      state.job.status,
      [
        "DELEGATE_INVALID",
        "DELEGATE_UNKNOWN",
        "DELEGATE_FAIL",
        "DELEGATE_BLOCKED",
      ].includes(name)
        ? "failed"
        : "done",
      name,
    );
    assert.equal(
      readFileSync(join(project, "README.md"), "utf8"),
      originalReadme,
    );
    assert.ok(
      !existsSync(join(project, "WORKER_TEST.md")),
      "Downstream worker must not run on failure or non-delegate plans",
    );
    if (name === "DELEGATE_QUESTION")
      assert.ok(!state.activity.some((e) => e.stage === "review"));
    if (name === "DELEGATE_DIRECT")
      assert.ok(existsSync(join(project, "DIRECT.md")));
  }
  await delegatedRun("CONTEXT_OPTIONS");
  assert.match(turnMessages(state).map((m) => m.text).join("\n"), /① SQLite persistence/);
  await delegatedRun("CONTEXT_ALL", { fresh_context: true, request_id: "context-fresh" });
  assert.match(turnMessages(state).map((m) => m.text).join("\n"), /Previous numbered options are absent/);
  await delegatedRun("CONTEXT_ALL", { fresh_context: false, request_id: "context-retained" });
  assert.match(turnMessages(state).map((m) => m.text).join("\n"), /All three prior options are available/);
  console.log("PASS delegation history retains numbered options unless fresh context is explicitly requested (fixture prompt validation)");
  writeFileSync(join(project, "fixture-gate-path.txt"), project);
  await request("/jobs", {
    request: "DELEGATE_CANCEL",
    request_id: "delegation-cancel",
  });
  for (
    let i = 0;
    i < 100 && !existsSync(join(project, "delegation-started.txt"));
    i++
  )
    await pause(50);
  assert.ok(existsSync(join(project, "delegation-started.txt")));
  await request(`/jobs/${(await request("/state")).job.id}/cancel`, {});
  for (let i = 0; i < 100; i++) {
    state = await request("/state");
    if (state.job.status !== "running") break;
    await pause(50);
  }
  assert.equal(state.job.status, "cancelled");
  assert.ok(!state.activity.some((e) => e.stage === "delegate:2"));
  assert.ok(
    (await request(`/jobs/${delegatedJob}/efficiency`)).usage.some(
      (row) => row.stage === "integration",
    ),
  );
  console.log(
    "PASS delegation planning, sequential workers, independent review, direct/answer/question, invalid plans, failed worker stop and cancellation",
  );
  // Gates are outside the disposable copies: they prove overlap without changing task files.
  for (const scenario of ["SUCCESS", "CONFLICT", "FAIL", "BLOCKED", "CANCEL"]) {
    for (const file of ["PARALLEL_B.md", "PARALLEL_C.md", "parallel-A-started.txt", "parallel-B-started.txt", "release-parallel.txt", "parallel-B-finished.txt"]) {
      rmSync(join(project, file), { force: true });
    }
    writeFileSync(join(project, "PARALLEL_A.md"), "Uncommitted baseline\r\n");
    const index = readFileSync(join(project, ".git/index"));
    await request("/jobs", { request: `DELEGATE_PARALLEL_${scenario}`, request_id: `parallel-${scenario}` });
    for (let i = 0; i < 200; i++) {
      if (existsSync(join(project, "parallel-A-started.txt")) && existsSync(join(project, "parallel-B-started.txt"))) break;
      await pause(50);
    }
    assert.ok(existsSync(join(project, "parallel-A-started.txt")), scenario);
    assert.ok(existsSync(join(project, "parallel-B-started.txt")), "Independent B starts before A is released");
    assert.notEqual(readFileSync(join(project, "parallel-A-started.txt"), "utf8"), readFileSync(join(project, "parallel-B-started.txt"), "utf8"));
    assert.equal(readFileSync(join(project, "PARALLEL_A.md"), "utf8"), "Uncommitted baseline\r\n");
    assert.ok(!existsSync(join(project, "PARALLEL_B.md")));
    assert.ok(!existsSync(join(project, "PARALLEL_C.md")), "Dependent C cannot run early");
    if (scenario === "CONFLICT") writeFileSync(join(project, "PARALLEL_A.md"), "User edited during work\r\n");
    if (scenario === "CANCEL") await request(`/jobs/${(await request("/state")).job.id}/cancel`, {});
    else writeFileSync(join(project, "release-parallel.txt"), "continue");
    for (let i = 0; i < 200; i++) {
      state = await request("/state");
      if (state.job.status !== "running") break;
      await pause(50);
    }
    assert.equal(state.job.status, scenario === "SUCCESS" ? "done" : scenario === "CANCEL" ? "cancelled" : "failed", JSON.stringify(state.activity.filter((e) => e.kind === "error")));
    assert.deepEqual(readFileSync(join(project, ".git/index")), index, "Delegation must not modify the Git index");
    if (scenario === "SUCCESS") {
      assert.equal(readFileSync(join(project, "PARALLEL_A.md"), "utf8"), "Worker A\r\n");
      assert.equal(readFileSync(join(project, "PARALLEL_B.md"), "utf8"), "Worker B\r\n");
      assert.ok(existsSync(join(project, "PARALLEL_C.md")));
      assert.deepEqual(state.activity.filter((e) => e.kind === "task_merge").map((e) => e.data.task), [1, 2, 3]);
    } else {
      assert.equal(readFileSync(join(project, "PARALLEL_A.md"), "utf8"), scenario === "CONFLICT" ? "User edited during work\r\n" : "Uncommitted baseline\r\n");
      assert.ok(!existsSync(join(project, "PARALLEL_B.md")));
      assert.ok(!state.activity.some((e) => e.stage === "delegate:3"));
      if (scenario === "CONFLICT") assert.ok(state.activity.some((e) => e.kind === "error" && e.text.includes("Merge conflict")));
      if (scenario === "BLOCKED") {
        assert.ok(state.activity.some((e) => e.agent === "grok" && e.kind === "phase" && e.text === "Blocked"));
        assert.ok(state.activity.some((e) => e.agent === "codex" && e.kind === "phase" && e.text === "Stopped"));
        assert.ok(state.activity.some((e) => e.agent === "codex" && e.kind === "error" && e.data?.reason === "peer_failure" && e.data.cause_task === 1));
        assert.ok(turnMessages(state).some((m) => m.role === "codex" && m.stage === "error" && m.text.includes("Stopped because task 1")));
      }
    }
  }
  console.log("PASS separate-copy parallel overlap, dependency barrier, stable merges, dirty Git index, conflict preservation, peer failure and parallel cancellation");
  const envDir = join(project, ".venv");
  const envBin = join(envDir, process.platform === "win32" ? "Scripts" : "bin");
  mkdirSync(envBin, { recursive: true });
  writeFileSync(join(envDir, "pyvenv.cfg"), "Fixture virtual environment\n");
  copyFileSync(join(bin, "fixture" + exeSuffix), join(envBin, "python" + exeSuffix));
  await delegatedRun("DELEGATE_ENV");
  assert.equal(state.job.status, "done");
  console.log("PASS existing project venv is supplied as an interpreter hint without copying it");
  for (const coder of ["agy", "gemini", "agent"]) {
    await request(
      "/settings",
      { ...initial.settings, coder, reviewers: [] },
      "PUT",
    );
    await request("/jobs", {
      request: "Check this fixture.",
      request_id: coder,
    });
    for (let i = 0; i < 100; i++) {
      state = await request("/state");
      if (state.job.status !== "running") break;
      await pause(100);
    }
    assert.equal(state.job.status, "done", coder + " adapter failed");
    assert.ok(!turnMessages(state).some((m) => m.stage === "report"));
    if (coder === "agent")
      assert.equal(
        state.usage.agent,
        undefined,
        "Missing usage must not be invented",
      );
  }
  await request(
    "/settings",
    { ...initial.settings, coder: null, reviewers: ["codex"] },
    "PUT",
  );
  assert.ok(
    !existsSync(join(project, "wrong-provider.txt")),
    "Cursor must not execute Grok's generic agent command",
  );
  const reviewOnly = await request("/jobs", {
    request: "COMPACT_REPORT_FIXTURE Summarize in one sentence.",
    request_id: "review-only",
  });
  for (let i = 0; i < 100; i++) {
    state = await request("/state");
    if (state.job.status !== "running") break;
    await pause(100);
  }
  assert.equal(state.job.id, reviewOnly.id);
  assert.equal(state.job.status, "done");
  const onlyEvents = state.activity.filter((e) => e.job === reviewOnly.id);
  assert.ok(onlyEvents.some((e) => e.stage === "review"));
  assert.ok(!onlyEvents.some((e) => ["work", "refinement"].includes(e.stage)));
  const shortReport = turnMessages(state).find((m) => m.stage === "report");
  assert.equal(
    shortReport.report_summary,
    "The status changed to ready.\n\n**Lead** None · **Individual review** 1/1 responded",
  );
  assert.equal(
    shortReport.text,
    `${shortReport.report_summary}\n\n**Verification:** The reviewer checked the file.`,
  );
  const profileDir = join(root, ".claude-jw");
  mkdirSync(profileDir);
  mkdirSync(join(root, ".claude"));
  const profile = { name: "claude-jw", config_dir: profileDir };
  const { agent_profiles: _, ...legacySettings } = initial.settings;
  const profileSettings = { ...legacySettings, claude_profiles: [profile] };
  for (const [index, [coder, reviewer]] of [
    ["claude", "claude-jw"],
    ["claude-jw", "claude"],
  ].entries()) {
    const before = await request(
      "/settings",
      { ...profileSettings, coder, reviewers: [reviewer], language: "한국어" },
      "PUT",
    );
    assert.ok(before.agents.some((a) => a.id === "claude-jw" && a.installed));
    await request("/jobs", {
      request: "CHECK_CLAUDE_PROFILES",
      request_id: `claude-profiles-${index}`,
    });
    for (let i = 0; i < 100; i++) {
      state = await request("/state");
      if (state.job.status !== "running") break;
      await pause(100);
    }
    assert.equal(state.job.status, "done");
    const roles = { claude: "default Claude", "claude-jw": "Claude JW" };
    for (const [agent, stage] of [
      [coder, "work"],
      [reviewer, "review"],
      [coder, "discussion"],
      [reviewer, "discussion"],
    ]) {
      assert.ok(
        turnMessages(state).some(
          (m) =>
            m.role === agent &&
            m.stage === stage &&
            m.text.includes(roles[agent]),
        ),
        `${agent} must publish its own ${stage} output`,
      );
    }
    const report = turnMessages(state).find(
      (m) => m.role === "council" && m.stage === "report",
    );
    assert.ok(
      report.text.startsWith(
        "**담당** 1/1명 응답 · **개별 검수** 1/1명 응답\n\n",
      ),
    );
    assert.ok(
      state.activity.some(
        (e) =>
          e.kind === "note" &&
          e.agent === "claude-jw" &&
          e.text.includes("Claude JW"),
      ),
    );
    assert.equal(
      state.usage["claude-jw"].input_tokens -
        (before.usage["claude-jw"]?.input_tokens ?? 0),
      17 * (coder === "claude-jw" ? 3 : 2),
    );
    assert.equal(
      state.usage.claude.input_tokens - before.usage.claude.input_tokens,
      11 * (coder === "claude" ? 3 : 2),
    );
    assert.equal(state.limits["claude-jw"].windows[0].used, 20);
  }
  const renamed = await request(
    "/settings",
    {
      ...state.settings,
      agent_profiles: [{ ...profile, display_name: "Studio Claude" }],
    },
    "PUT",
  );
  assert.equal(renamed.settings.coder, "claude-jw");
  assert.equal(renamed.agent_labels["claude-jw"], "Studio Claude");
  assert.deepEqual(renamed.usage["claude-jw"], state.usage["claude-jw"]);
  assert.equal(renamed.limits["claude-jw"].windows[0].used, 20);
  const removed = await request("/settings", initial.settings, "PUT");
  assert.ok(!removed.agents.some((a) => a.id === "claude-jw"));
  assert.equal(removed.limits["claude-jw"], undefined);
  assert.ok(removed.messages.some((m) => m.role === "claude-jw"));
  const codexPrepared = await request("/codex/accounts/prepare", {
    request_id: randomUUID(),
  });
  assert.match(codexPrepared.login_command, /CODEX_HOME/);
  assert.match(
    codexPrepared.login_command,
    /cli_auth_credentials_store=file login/,
  );
  const checkCodex = () =>
    request("/codex/accounts/check", {
      config_dir: codexPrepared.config_dir,
    });
  assert.equal((await checkCodex()).status, "sign_in_required");
  writeFileSync(join(codexPrepared.config_dir, "fixture-signed-in"), "");
  assert.equal((await checkCodex()).status, "connected");
  const codexProfile = {
    name: codexPrepared.name,
    config_dir: codexPrepared.config_dir,
    display_name: "Second Codex",
  };
  await request(
    "/settings",
    {
      ...initial.settings,
      coder: codexProfile.name,
      reviewers: ["codex"],
      agent_profiles: [codexProfile, profile],
    },
    "PUT",
  );
  await request("/jobs", {
    request: "CHECK_CODEX_PROFILES",
    request_id: "codex-profiles",
  });
  for (let i = 0; i < 200; i++) {
    state = await request("/state");
    if (
      state.job.status === "done" &&
      state.limits[codexProfile.name]?.status === "ok"
    )
      break;
    if (i % 10 === 0) await request("/usage/refresh", {});
    await pause(100);
  }
  assert.equal(state.job.status, "done");
  assert.ok(
    turnMessages(state).some(
      (m) =>
        m.role === codexProfile.name &&
        m.stage === "work" &&
        m.text.includes("Extra Codex profile"),
    ),
  );
  assert.ok(
    turnMessages(state).some(
      (m) =>
        m.role === "codex" &&
        m.stage === "review" &&
        m.text.includes("Default Codex"),
    ),
  );
  assert.equal(state.limits[codexProfile.name].windows[0].used, 67);
  assert.equal(state.limits.codex.windows[0].used, 31);
  assert.equal(state.limits["claude-jw"].status, "cli_only");
  await request("/settings", initial.settings, "PUT");
  await request("/maintenance", { enabled: true });
  const gated = await fetch(runtime.url + "/v1/jobs", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + runtime.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      request: "blocked during update",
      request_id: "gated",
    }),
  });
  assert.equal(gated.status, 400);
  await request("/maintenance", { enabled: false });
  const controller = new AbortController();
  const stream = await fetch(runtime.url + "/v1/events?after=0", {
    headers: { Authorization: "Bearer " + runtime.token },
    signal: controller.signal,
  });
  const reader = stream.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.ok(first.includes("data:"));
  controller.abort();
  const waiting = await request("/jobs", {
    request: "WAIT_FOR_CANCEL",
    request_id: "cancel",
  });
  for (let i = 0; i < 50 && !existsSync(join(project, "fixture-pids.txt")); i++)
    await pause(100);
  const pids = readFileSync(join(project, "fixture-pids.txt"), "utf8")
    .split("\n")
    .map(Number);
  try {
    writeFileSync(
      join(data, "runtime.json"),
      JSON.stringify({ ...runtime, revision: runtimeRevision - 1 }),
    );
    const blocked = spawnSync(exe, ["--ensure-server"], {
      env,
      windowsHide: true,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(
      blocked.status,
      1,
      "An incompatible busy engine must not be replaced",
    );
    assert.equal((await request("/state")).job.status, "running");
  } finally {
    writeFileSync(join(data, "runtime.json"), JSON.stringify(runtime));
  }
  const unsafeUpdate = await fetch(runtime.url + "/v1/maintenance", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + runtime.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(unsafeUpdate.status, 400);
  const conflict = await fetch(runtime.url + "/v1/jobs", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + runtime.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ request: "another", request_id: "conflict" }),
  });
  assert.equal(conflict.status, 409);
  await request("/jobs/" + waiting.id + "/cancel", {});
  for (let i = 0; i < 50; i++) {
    state = await request("/state");
    if (state.job.status === "cancelled") break;
    await pause(100);
  }
  assert.equal(state.job.status, "cancelled");
  for (const pid of pids) {
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(pid, 0);
        await pause(100);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        alive = false;
      }
    }
    assert.equal(alive, false, "Cancelled subprocess tree is still alive");
  }
  await request("/draft", { folder: project, text: "Saved draft 한글" }, "PUT");
  const missingProject = join(root, "removed-project");
  mkdirSync(missingProject);
  await request(
    "/settings",
    { ...state.settings, folder: missingProject },
    "PUT",
  );
  await request(
    "/draft",
    { folder: missingProject, text: "Before folder removal" },
    "PUT",
  );
  rmdirSync(missingProject);
  await request(
    "/draft",
    { folder: missingProject, text: "Retained draft after removal 한글" },
    "PUT",
  );
  const missingState = await request("/state");
  assert.equal(missingState.project_available, false);
  assert.equal(missingState.draft, "Retained draft after removal 한글");
  await request("/settings", { ...state.settings, folder: project }, "PUT");
  assert.equal((await request("/state")).draft, "Saved draft 한글");
  mkdirSync(missingProject);
  await request(
    "/settings",
    { ...state.settings, folder: missingProject },
    "PUT",
  );
  assert.equal((await request("/state")).draft, missingState.draft);
  await request("/settings", { ...state.settings, folder: project }, "PUT");
  console.log(
    "PASS draft retention after project removal and switching to an existing project",
  );
  const cursor = (await request("/state")).cursor;
  daemon.kill();
  await new Promise((r) => daemon.once("exit", r));
  daemon = spawn(exe, ["--serve"], { env, windowsHide: true, stdio: "ignore" });
  await pause(1500);
  runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  state = await request("/state");
  assert.deepEqual(await request(changesPath), recordedChanges);
  assert.deepEqual(await request(folderChangesPath), folderChanges);
  assert.ok(
    state.messages.some(
      (m) =>
        m.report_summary === shortReport.report_summary &&
        m.text === shortReport.text,
    ),
  );
  assert.equal(state.draft, "Saved draft 한글");
  assert.deepEqual(
    await request("/claude/accounts/prepare", prepareBody),
    prepared,
  );
  assert.ok(state.cursor >= cursor);
  assert.ok(state.messages.some((m) => m.role === "council"));
  await request("/settings", { ...(await request("/state")).settings, coder: "claude", reviewers: [], workers: [], execution_mode: "review", permissions: "all" }, "PUT");
  await request("/jobs", { thread: "review2", agent: "codex", request: "PANE_EDIT", request_id: randomUUID() });
  for (let i = 0; i < 100; i++) {
    state = await request("/state?thread=review2");
    if (state.job?.status !== "running") break;
    await pause(50);
  }
  assert.equal(state.job.status, "done");
  assert.ok(!existsSync(join(project, "pane-edit.txt")), "Secondary panel must leave the original project untouched");
  const paneReport = state.messages.find((message) => message.text.includes("Changed in independent working copy:"))?.text;
  assert.ok(paneReport?.includes("pane-edit.txt"));
  const paneCopy = paneReport.match(/Changed in independent working copy: (.+)\nPaths:/)?.[1]?.replace(/^\\\\\?\\/, "");
  assertTaskCopy(paneCopy);
  assert.equal(readFileSync(join(paneCopy, "pane-edit.txt"), "utf8"), "edited by codex");
  rmSync(paneCopy, { recursive: true, force: true });
  await request("/jobs", { agent: "claude", broadcast_agents: ["claude", "codex"], broadcast_threads: ["review3"], request: "BROADCAST_EDIT", request_id: randomUUID() });
  for (let i = 0; i < 150; i++) {
    state = await request("/state");
    if (state.job?.status !== "running") break;
    await pause(50);
  }
  assert.equal(state.job.status, "done", JSON.stringify(state.activity.filter((event) => event.kind === "error")));
  assert.deepEqual(state.job.broadcast_agents, ["claude", "codex"]);
  assert.deepEqual(state.job.broadcast_threads, ["review3"]);
  assert.equal(readFileSync(join(project, "broadcast-edit.txt"), "utf8"), "integrated by main");
  assert.ok(state.activity.some((event) => event.stage === "integration"));
  assert.ok(state.messages.at(-1)?.text.includes("Proposal outcome"));
  assert.ok(state.messages.at(-1)?.text.includes("reworked by main"));
  assert.ok(state.messages.at(-1)?.text.includes("agents proposed different content"));
  const sharedPane = await request("/state?thread=review3");
  assert.ok(sharedPane.messages.some((message) => message.stage === "shared-request" && message.text === "BROADCAST_EDIT"));
  assert.ok(sharedPane.messages.some((message) => message.stage === "shared-proposal" && message.role === "codex"));
  assert.ok(!(await request("/state?thread=review2")).messages.some((message) => message.stage === "shared-request" && message.text === "BROADCAST_EDIT"));
  await request("/jobs", { agent: "claude", broadcast_agents: ["claude", "codex"], broadcast_threads: ["review3"], request: "BROADCAST_ANALYZE", request_id: randomUUID() });
  for (let i = 0; i < 150; i++) {
    state = await request("/state");
    if (state.job?.status !== "running") break;
    await pause(50);
  }
  assert.equal(state.job.status, "done");
  assert.ok(state.messages.some((message) => message.text.includes("Combined the independent analyses without changing files.")));
  const analyzedProposal = state.messages.find((message) => message.stage === "proposal:1" && message.role === "codex" && message.text.includes("Read the project."));
  assert.equal(analyzedProposal?.text, "Read the project.\n\nInspected the project without changing files.");
  assert.ok((await request("/state?thread=review3")).messages.some((message) => message.stage === "shared-proposal" && message.text === analyzedProposal.text));
  assert.ok(!state.messages.at(-1).text.includes("Integrated paths: none"));
  writeFileSync(join(project, "fixture-gate-path.txt"), project);
  for (const name of ["claude", "codex"]) rmSync(join(project, `broadcast-${name}-started.txt`), { force: true });
  rmSync(join(project, "release-broadcast.txt"), { force: true });
  await request("/jobs", { agent: "claude", broadcast_agents: ["claude", "codex"], request: "BROADCAST_CONFLICT", request_id: randomUUID() });
  for (let i = 0; i < 100; i++) {
    if (["claude", "codex"].every((name) => existsSync(join(project, `broadcast-${name}-started.txt`)))) break;
    await pause(50);
  }
  assert.ok(["claude", "codex"].every((name) => existsSync(join(project, `broadcast-${name}-started.txt`))), "Both proposals should start before release");
  writeFileSync(join(project, "broadcast-edit.txt"), "user changed original");
  writeFileSync(join(project, "release-broadcast.txt"), "continue");
  for (let i = 0; i < 150; i++) {
    state = await request("/state");
    if (state.job?.status !== "running") break;
    await pause(50);
  }
  assert.equal(state.job.status, "failed");
  assert.equal(readFileSync(join(project, "broadcast-edit.txt"), "utf8"), "user changed original");
  const broadcastConflict = state.messages.find((message) => message.text.includes("Merge conflict: broadcast-edit.txt"))?.text;
  assert.ok(broadcastConflict);
  const retained = broadcastConflict.match(/Changes retained in local temporary copy: (.+)/)?.[1]?.trim().replace(/^\\\\\?\\/, "");
  assertTaskCopy(retained);
  rmSync(retained, { recursive: true, force: true });
  console.log("PASS secondary edits remain separate and shared same-task proposals are combined by the main agent (CLI fixtures)");
  // A host stop must also close the CLI descendants, not just explicit job cancellation.
  rmSync(join(project, "fixture-pids.txt"), { force: true });
  await request("/jobs", {
    request: "WAIT_FOR_CANCEL",
    request_id: "host-stop",
  });
  for (let i = 0; i < 50 && !existsSync(join(project, "fixture-pids.txt")); i++)
    await pause(100);
  const stoppingPids = readFileSync(join(project, "fixture-pids.txt"), "utf8")
    .split("\n")
    .map(Number);
  const exited = new Promise((r) => daemon.once("exit", r));
  daemon.kill();
  await exited;
  for (const pid of stoppingPids) {
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(pid, 0);
        await pause(100);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        alive = false;
      }
    }
    assert.equal(alive, false, "Host shutdown left a CLI descendant alive");
  }
  daemon = null;
  console.log(
    "PASS authenticated API, validation, idempotency, coder + review + conference + report, usage totals, SSE replay, cancellation tree, restart persistence, host shutdown tree, compatible/busy host bootstrap",
  );
} finally {
  if (daemon) {
    daemon.kill();
    await pause(500);
  }
  assert.ok(root.startsWith(join(tmpdir(), "council-rust-test-")));
  rmSync(root, { recursive: true, force: true });
}
