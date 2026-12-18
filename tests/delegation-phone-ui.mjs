// Isolated embedded-phone UI check. Uses fixture CLIs; no provider calls or Vite.
import { chromium, expect } from "@playwright/test";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, delimiter } from "node:path";
import { createServer } from "node:net";
import assert from "node:assert/strict";

const root = mkdtempSync(join(tmpdir(), "council-delegation-phone-"));
const data = join(root, "data"),
  project = join(root, "project"),
  bin = join(root, "bin");
for (const dir of [data, project, bin]) mkdirSync(dir);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let daemon, browser, runtime;
try {
  const fixture = join(bin, "fixture.exe");
  const compiled = spawnSync(
    "rustc",
    ["tests/fixture_agent.rs", "-o", fixture],
    { encoding: "utf8" },
  );
  assert.equal(compiled.status, 0, compiled.stderr);
  for (const name of [
    "claude",
    "codex",
    "grok",
    "agy",
    "gemini",
    "cursor-agent",
  ])
    copyFileSync(fixture, join(bin, `${name}.exe`));
  writeFileSync(join(project, "README.md"), "Original README\n");
  writeFileSync(
    join(data, "settings.json"),
    JSON.stringify({
      folder: project,
      coder: "claude",
      execution_mode: "delegate",
      workers: ["grok", "codex"],
      reviewers: [],
      permissions: "coder",
      language: "English",
    }),
  );
  daemon = spawn(
    resolve("src-tauri/target/debug/CouncilHost.exe"),
    ["--serve"],
    {
      env: {
        ...process.env,
        AGENT_COUNCIL_DATA: data,
        AGENT_COUNCIL_AUTH_HOME: root,
        CLAUDE_CONFIG_DIR: join(root, ".claude"),
        GROK_HOME: join(root, ".grok"),
        PATH: bin + delimiter + process.env.PATH,
      },
      windowsHide: true,
      stdio: "ignore",
    },
  );
  for (let i = 0; i < 150 && !existsSync(join(data, "runtime.json")); i++)
    await pause(100);
  runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  const local = async (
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
    return value;
  };
  const port = await new Promise((r, j) => {
    const server = createServer();
    server.on("error", j);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => r(port));
    });
  });
  const origin = `http://127.0.0.1:${port}`;
  await local("/companion", { enabled: true, origin, port }, "PUT");
  let invitation;
  for (let i = 0; i < 100; i++) {
    try {
      invitation = await local("/companion/invitations", { allow_work: true });
      break;
    } catch {
      await pause(100);
    }
  }
  assert.ok(invitation);
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(invitation.url);
  await page
    .getByLabel("Device name", { exact: true })
    .fill("Delegation phone");
  await page
    .getByRole("button", { name: "Request connection", exact: true })
    .click();
  await expect(
    page.getByText("Waiting for host approval", { exact: true }),
  ).toBeVisible();
  await local(`/companion/invitations/${invitation.id}/approve`, {});
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  writeFileSync(join(project, "fixture-gate-path.txt"), project);
  await page.locator(".phone-composer textarea").fill("DELEGATE_WAIT");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const plan = page.locator(".delegation-plan");
  await expect(plan).toContainText("Grok · Running", { timeout: 15000 });
  await expect(plan).toContainText("Codex · Waiting");
  await page.reload();
  await expect(plan).toContainText("Grok · Running");
  await plan.scrollIntoViewIfNeeded();
  await page.screenshot({ path: ".runtime-test/phone-delegation.png" });
  const bounds = await plan.evaluate((el) => ({
    right: el.getBoundingClientRect().right,
    width: innerWidth,
    height: el.getBoundingClientRect().height,
  }));
  assert.ok(bounds.right <= bounds.width + 1 && bounds.height <= 221);
  writeFileSync(join(project, "release-delegation.txt"), "continue");
  await expect(plan).toContainText("Codex · Applied", { timeout: 15000 });
  await expect(plan).toContainText("Grok · Applied");
  assert.match(
    readFileSync(join(project, "README.md"), "utf8"),
    /Updated by Grok/,
  );
  assert.match(
    readFileSync(join(project, "WORKER_TEST.md"), "utf8"),
    /Verified by Codex/,
  );
  await page.locator(".phone-composer textarea").fill("DELEGATE_PARALLEL_UI");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(plan).toContainText("Grok · Running", { timeout: 15000 });
  await expect(plan).toContainText("Codex · Running");
  await expect(plan).toContainText("Grok · Waiting");
  await expect(page.locator(".workflow-count")).toContainText("0/3");
  await page.reload();
  await expect(plan).toContainText("Codex · Running");
  await plan.scrollIntoViewIfNeeded();
  await page.screenshot({ path: ".runtime-test/phone-delegation-parallel.png" });
  const parallelBounds = await plan.evaluate((el) => ({right: el.getBoundingClientRect().right, width: innerWidth, height: el.getBoundingClientRect().height}));
  assert.ok(parallelBounds.right <= parallelBounds.width + 1 && parallelBounds.height <= 221);
  writeFileSync(join(project, "release-parallel.txt"), "continue");
  await expect(plan).toContainText("Codex · Applied", { timeout: 15000 });
  await expect.poll(() => existsSync(join(project, "PARALLEL_C.md"))).toBe(true);
  await expect.poll(async () => (await local("/state")).job.status).toBe("done");
  rmSync(join(project, "release-parallel.txt"), { force: true });
  await page.locator(".phone-composer textarea").fill("DELEGATE_PARALLEL_BLOCKED");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(plan).toContainText("Codex · Running", { timeout: 15000 });
  writeFileSync(join(project, "release-parallel.txt"), "continue");
  await expect(plan).toContainText("Grok · Blocked", { timeout: 15000 });
  await expect(plan).toContainText("Codex · Stopped");
  await page.locator(".phone-tabs button").filter({hasText:"Codex"}).click();
  await expect(page.locator(".phone-conversation")).toContainText("Stopped because task 1");
  await expect(page.locator(".phone-message[role=status] strong")).toBeInViewport();
  await page.reload();
  await page.locator(".phone-tabs button").filter({hasText:"Codex"}).click();
  await expect(page.locator(".phone-conversation")).toContainText("Stopped because task 1");
  await page.screenshot({ path: ".runtime-test/phone-delegation-blocked.png" });
  assert.deepEqual(errors, []);
  console.log(
    "PASS embedded phone delegation pairing, worker progress, reload recovery, bounded layout and actual fixture file changes",
  );
} finally {
  await browser?.close();
  if (daemon && daemon.exitCode === null) {
    const exited = new Promise((r) => daemon.once("exit", r));
    daemon.kill();
    await Promise.race([exited, pause(5000)]);
  }
  await pause(300);
  assert.ok(
    resolve(root).startsWith(
      resolve(join(tmpdir(), "council-delegation-phone-")),
    ),
  );
  rmSync(root, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 150,
  });
}
