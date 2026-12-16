import { chromium, expect } from "@playwright/test";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  copyFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
const root = mkdtempSync(join(tmpdir(), "council-ui-test-")),
  project = join(root, "project"),
  bin = join(root, "bin"),
  data = join(root, "data");
mkdirSync(project);
mkdirSync(data);
writeFileSync(join(project, "main.rs"), "fn main() {}\n// 한글 파일 내용\n");
mkdirSync(bin);
let web, browser, runtime;
const errors = [];
let checks = 0;
const pass = (name) => {
  checks++;
  console.log("PASS", name);
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const compile = spawnSync(
    "rustc",
    ["tests/fixture_agent.rs", "-o", join(bin, "fixture.exe")],
    { encoding: "utf8" },
  );
  assert.equal(compile.status, 0, compile.stderr);
  for (const a of [
    "claude",
    "codex",
    "agy",
    "grok",
    "agent",
    "cursor-agent",
    "gemini",
  ])
    copyFileSync(join(bin, "fixture.exe"), join(bin, a + ".exe"));
  writeFileSync(
    join(data, "settings.json"),
    JSON.stringify({
      folder: project,
      coder: "claude",
      reviewers: ["codex", "grok"],
      language: "English",
      permissions: "all",
    }),
  );
  const env = {
    ...process.env,
    AGENT_COUNCIL_DATA: data,
    AGENT_COUNCIL_AUTH_HOME: root,
    CLAUDE_CONFIG_DIR: join(root, ".claude"),
    GROK_HOME: join(root, ".grok"),
    PATH: bin + ";" + process.env.PATH,
  };
  try {
    await fetch("http://127.0.0.1:1420");
    throw Error(
      "Port 1420 is already in use; stop the earlier development server before UI tests.",
    );
  } catch (error) {
    if (String(error).includes("already in use")) throw error;
  }
  web = spawn(
    process.execPath,
    ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1"],
    { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  web.stdout.on("data", (b) => (output += b));
  web.stderr.on("data", (b) => (output += b));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch("http://127.0.0.1:1420")).ok) break;
    } catch {}
    if (web.exitCode !== null) throw Error(output);
    await pause(100);
  }
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1180, height: 820 },
  });
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("file:///" + resolve("index.html").replaceAll("\\", "/"));
  await expect(
    page.getByRole("heading", { name: "Agent Council", exact: true }),
  ).toBeVisible();
  pass("Opening source index.html shows a useful launch screen");
  const start = Date.now();
  await page.goto("http://127.0.0.1:1420");
  await expect(page.getByText("Engine connected", { exact: true })).toBeVisible(
    { timeout: 25000 },
  );
  assert.ok(Date.now() - start < 15000, "Browser startup exceeded 15 seconds");
  pass("Browser connects to the real isolated Rust engine");
  await page.route("**/v1/update", (route) =>
    route.fulfill({
      json: {
        channel: "windows-package",
        available: false,
        version: "3.2.0-beta.3",
        url: "ms-windows-store://downloadsandupdates",
        asset: null,
      },
    }),
  );
  await page.getByTitle("App menu", { exact: true }).click();
  await page.getByRole("button", { name: "Check for updates" }).click();
  const packageUpdates = page.getByRole("dialog", { name: "Software update" });
  await expect(
    packageUpdates.getByRole("heading", { name: "Windows package updates" }),
  ).toBeVisible();
  await expect(
    packageUpdates.getByRole("button", { name: "Open Microsoft Store" }),
  ).toBeVisible();
  await expect(
    packageUpdates.getByRole("button", { name: "Download & restart" }),
  ).toHaveCount(0);
  await page.screenshot({ path: ".runtime-test/msix-update-dialog.png" });
  await page.keyboard.press("Escape");
  await expect(packageUpdates).toHaveCount(0);
  await page.unroute("**/v1/update");
  pass(
    "Windows packages show Store update guidance and no portable install action",
  );
  runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  const req = async (path, body, method = body ? "POST" : "GET") => {
    const r = await fetch(runtime.url + "/v1" + path, {
      method,
      headers: {
        Authorization: "Bearer " + runtime.token,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const v = await r.json();
    assert.ok(r.ok, JSON.stringify(v));
    return v;
  };
  await page
    .getByRole("button", { name: "Choose lead agent", exact: true })
    .click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("menu").getByRole("button", { name: /Codex/ }).click();
  await expect
    .poll(async () => (await req("/state")).settings.coder)
    .toBe("codex");
  pass("Lead selector changes the lead directly without opening settings");
  await page
    .getByRole("button", { name: "Execution permissions", exact: true })
    .click();
  await page
    .getByRole("menu")
    .getByRole("button", { name: "Standard permissions", exact: true })
    .click();
  await expect
    .poll(async () => (await req("/state")).settings.permissions)
    .toBe("restricted");
  pass("Permission selector changes only the permission policy");
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Agent team", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: /^Lead agent/ }),
  ).toBeVisible();
  const profileDir = join(root, ".claude-studio");
  mkdirSync(profileDir);
  writeFileSync(join(profileDir, "fixture-signed-in"), "");
  await page.getByText("Claude accounts", { exact: true }).click();
  const accountPanel = page.locator(".claude-accounts");
  await expect(
    accountPanel.getByText("Signed in", { exact: true }),
  ).toBeVisible();
  await expect(
    accountPanel.getByText("default-fixture@example.invalid", { exact: true }),
  ).toBeVisible();
  await accountPanel
    .getByRole("button", { name: "Connect existing account", exact: true })
    .click();
  await expect(accountPanel.getByText("studio", { exact: true })).toBeVisible();
  await expect(
    accountPanel.getByText("extra-fixture@example.invalid", { exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: ".runtime-test/ui-claude-accounts.png" });
  await accountPanel
    .getByRole("button", { name: "Connect", exact: true })
    .click();
  await page
    .locator(".agent-choice")
    .filter({ hasText: "Claude Code 2" })
    .click();
  await expect(
    page.locator(".review-choice").filter({ hasText: "Claude Code 2" }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(
    page
      .getByRole("button", { name: "Claude Code 2 usage", exact: true })
      .locator(".quota-name"),
  ).toHaveText("Claude Code 2");
  const profileId = (await req("/state")).settings.coder;
  assert.match(profileId, /^claude-[0-9a-f]{32}$/);
  assert.equal((await req("/state")).agent_labels[profileId], "Claude Code 2");
  pass("Agents discovers and connects an existing Claude sign-in");
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await accountPanel.getByText("Claude accounts", { exact: true }).click();
  await expect(
    accountPanel.getByText("extra-fixture@example.invalid", { exact: true }),
  ).toBeVisible();
  await expect(
    accountPanel.getByText("Claude Code 2", { exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: ".runtime-test/ui-claude-profile-name.png" });
  await accountPanel.getByText("Claude Code 2", { exact: true }).click();
  await accountPanel
    .getByRole("button", { name: "Rename", exact: true })
    .click();
  await accountPanel.getByLabel("Display name").fill("Studio Claude");
  await accountPanel.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Studio Claude usage", exact: true }),
  ).toBeVisible();
  assert.equal((await req("/state")).settings.coder, profileId);
  pass(
    "Renaming a Claude account preserves its participant ID and selected role",
  );
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await accountPanel.getByText("Claude accounts", { exact: true }).click();
  await accountPanel
    .getByRole("button", { name: "Sign in to a new account", exact: true })
    .click();
  const prepareRequests = [];
  let lostPreparation;
  await page.route("**/v1/claude/accounts/prepare", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    prepareRequests.push(route.request().postDataJSON());
    if (prepareRequests.length === 1) {
      const response = await route.fetch();
      lostPreparation = await response.json();
      await route.abort("connectionreset");
    } else {
      await route.continue();
    }
  });
  const prepared = page.waitForResponse(
    (response) =>
      response.url().endsWith("/v1/claude/accounts/prepare") && response.ok(),
  );
  await accountPanel
    .getByRole("button", { name: "Prepare login", exact: true })
    .click();
  const pending = await (await prepared).json();
  await page.unroute("**/v1/claude/accounts/prepare");
  assert.equal(prepareRequests.length, 2);
  assert.match(prepareRequests[0].request_id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(prepareRequests[1], prepareRequests[0]);
  assert.deepEqual(pending, lostPreparation);
  pass(
    "Claude login preparation recovers a lost response without duplicating the account folder",
  );
  await expect(
    accountPanel.getByRole("button", {
      name: "Copy login command",
      exact: true,
    }),
  ).toBeVisible();
  const checkLogin = async (status) => {
    const checked = page.waitForResponse((response) =>
      response.url().endsWith("/v1/claude/accounts/check"),
    );
    await accountPanel
      .getByRole("button", { name: "Check sign-in", exact: true })
      .click();
    const response = await checked;
    const result = await response.json();
    assert.equal(response.status(), 200, JSON.stringify(result));
    assert.equal(result.status, status);
  };
  await checkLogin("sign_in_required");
  writeFileSync(join(pending.config_dir, "fixture-signed-in"), "");
  await checkLogin("connected");
  await expect(
    accountPanel
      .locator(".claude-account-connect")
      .getByText("extra-fixture@example.invalid", { exact: true }),
  ).toBeVisible();
  await accountPanel
    .getByRole("button", { name: "Connect", exact: true })
    .click();
  await page.locator(".agent-choice").filter({ hasText: "Codex" }).click();
  await page
    .locator(".review-choice")
    .filter({ hasText: "Claude Code 3" })
    .click();
  for (const name of ["Studio Claude", "Claude Code 3"]) {
    const row = accountPanel
      .locator("details.claude-account-row")
      .filter({ has: page.getByText(name, { exact: true }) });
    await row.getByText(name, { exact: true }).click();
    await row.getByRole("button", { name: "Disconnect", exact: true }).click();
  }
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect
    .poll(async () => (await req("/state")).settings.agent_profiles)
    .toEqual([]);
  assert.ok(!(await req("/state")).settings.reviewers.includes(pending.name));
  pass(
    "Agents prepares a separate login and disconnects accounts without leaving a selected role",
  );
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Settings", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".settings-nav-bottom")).toContainText(
    `v${(await req("/state")).version}`,
  );
  await expect(
    page.getByRole("heading", { name: "Project folder", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Lead agent/ })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "Appearance", exact: true }).click();
  await page.getByRole("button", { name: "Dark", exact: true }).click();
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  pass("General settings opens workspace; appearance saves independently");
  page.once("dialog", (d) => d.accept(project));
  await page.locator(".breadcrumb").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  pass("Project breadcrumb opens project selection, not settings");
  await page.route("**/v1/settings", async (route) => {
    await pause(500);
    await route.continue();
  });
  await page
    .getByRole("button", { name: "Choose lead agent", exact: true })
    .click();
  await page
    .getByRole("menu")
    .getByRole("button", { name: /Claude Code/ })
    .click();
  const input = page.locator(".composer textarea");
  await input.fill("한글 입력 중");
  await expect
    .poll(async () => (await req("/state")).settings.coder)
    .toBe("claude");
  await expect(input).toHaveValue("한글 입력 중");
  await page.unroute("**/v1/settings");
  pass("A delayed settings response does not overwrite newly typed text");
  await page.getByRole("button", { name: "Browse project files" }).click();
  const projectFiles = page.getByRole("region", { name: "Project files" });
  await expect(
    projectFiles.getByRole("button", { name: "main.rs", exact: true }),
  ).toBeVisible();
  await projectFiles
    .getByRole("button", { name: "Add to request: main.rs" })
    .click();
  await expect(input).toHaveValue(/@\{main\.rs\}/);
  await expect(
    page.getByRole("button", { name: "Remove file: main.rs" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Remove file: main.rs" }).click();
  await expect(input).not.toHaveValue(/@\{main\.rs\}/);
  await projectFiles
    .getByRole("button", { name: "main.rs", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: "File preview" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close file" }).click();
  await page.screenshot({ path: ".runtime-test/ui-project-files.png" });
  await projectFiles.getByRole("button", { name: "Close" }).click();
  await input.fill("Fix @ma");
  await expect(
    page
      .getByRole("listbox", { name: "Project files" })
      .getByRole("option", { name: /main.rs/ }),
  ).toBeVisible();
  await input.press("Enter");
  await expect(input).toHaveValue("Fix @{main.rs}");
  await expect.poll(async () => (await req("/state")).draft_attachments?.[0]?.fingerprint).toMatch(/^sha256:/);
  await page.reload();
  await expect(input).toHaveValue("Fix @{main.rs}");
  await expect(page.getByRole("button", { name: "Remove file: main.rs" })).toBeVisible();
  pass(
    "Project browser previews and inserts files; @ search selects a scoped file without sending",
  );
  await input.fill("한글 입력 중");
  await input.dispatchEvent("compositionstart");
  await input.dispatchEvent("keydown", {
    key: "Enter",
    code: "Enter",
    isComposing: true,
  });
  assert.equal((await req("/state")).messages.length, 0);
  await input.dispatchEvent("compositionend", { data: "한글 입력 중" });
  await input.press("Shift+Enter");
  await expect(input).toHaveValue("한글 입력 중\n");
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(input).toHaveValue("한글 입력 중\n");
  pass(
    "IME Enter does not send; Shift+Enter and focus changes preserve the draft",
  );
  await page.reload();
  await expect(
    page.getByText("Engine connected", { exact: true }),
  ).toBeVisible();
  await expect(page.locator(".composer textarea")).toHaveValue(
    "한글 입력 중\n",
  );
  pass("Draft survives reload");
  let s = await req("/state");
  await req(
    "/settings",
    { ...s.settings, coder: "claude", reviewers: ["codex", "grok"] },
    "PUT",
  );
  await page.reload();
  await expect(
    page.getByText("Engine connected", { exact: true }),
  ).toBeVisible();
  await page.locator(".composer textarea").fill("LIVE_PROGRESS");
  await page.locator(".composer textarea").press("Enter");
  await page.locator(".agent-pane select").first().selectOption("claude");
  const liveProgress = page
    .locator(".agent-pane")
    .first()
    .getByRole("article", { name: "Live progress" });
  await expect(liveProgress).toContainText(
    "Inspecting the selected files. Checking the relevant tests.",
    { timeout: 2500 },
  );
  assert.equal((await req("/state")).job.status, "running");
  await page.screenshot({ path: ".runtime-test/ui-live-progress.png" });
  writeFileSync(join(project, "release-live-progress.txt"), "continue");
  await expect(liveProgress).toHaveCount(0, { timeout: 20000 });
  await expect(
    page.getByRole("region", { name: "Council progress" }),
  ).toContainText("Ready for your next step", { timeout: 20000 });
  pass(
    "Public progress streams into the result pane before completion, including a final delta followed by silence",
  );
  await page.locator(".composer textarea").fill("SMOOTH_PROGRESS");
  await page.locator(".composer textarea").press("Enter");
  const progress = page.getByRole("region", { name: "Council progress" });
  // A labelled section is exposed as a region to assistive technology.
  await expect(progress).toContainText("1/2 finished", { timeout: 12000 });
  await expect(progress).toContainText("Gathering independent perspectives");
  await page.locator(".agent-pane select").first().selectOption("codex");
  const fastPane = page.locator(".agent-pane").first();
  await expect(
    fastPane
      .locator(".pane-report")
      .getByRole("heading", { name: "Fast review" }),
  ).toBeVisible();
  assert.equal((await req("/state")).job.status, "running");
  await page.screenshot({ path: ".runtime-test/workflow-review.png" });
  pass(
    "Fast review is readable immediately while the progress rail counts the remaining peer",
  );
  await fastPane.locator(".pane-content").evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
  });
  writeFileSync(join(project, "release-slow-review.txt"), "continue");
  await expect(progress).toContainText("Ready for your next step", {
    timeout: 20000,
  });
  await expect(
    fastPane.getByRole("button", { name: "New results ↓" }),
  ).toBeVisible();
  assert.equal(
    await fastPane.locator(".pane-content").evaluate((el) => el.scrollTop),
    0,
  );
  await fastPane.getByRole("button", { name: "New results ↓" }).click();
  await page.locator(".agent-pane select").first().selectOption("claude");
  pass(
    "New discussion results do not pull a reader away from an earlier review",
  );
  const git = spawnSync("git", ["init", "-q"], {
    cwd: project,
    encoding: "utf8",
  });
  assert.equal(git.status, 0, git.stderr);
  writeFileSync(
    join(project, "fixture-implementation.txt"),
    "before this run\n",
  );
  await page.locator(".composer textarea").fill("IMPLEMENT_REVIEW_FIX");
  await page.locator(".composer textarea").press("Enter");
  await expect(page.locator(".current-request")).toContainText(
    "IMPLEMENT_REVIEW_FIX",
  );
  await expect(page.locator(".job-badge.done")).toBeVisible({ timeout: 15000 });
  s = await req("/state");
  assert.equal(
    readFileSync(join(project, "fixture-implementation.txt"), "utf8"),
    "corrected",
  );
  assert.equal(s.messages.filter((m) => m.stage === "refinement").length, 1);
  assert.equal(s.messages.filter((m) => m.stage === "verification").length, 2);
  assert.ok(s.job_usage.some((row) => row.stage === "refinement"));
  await expect(page.locator(".job-tokens summary")).toContainText(
    "Job tokens and review metrics",
  );
  await page.locator(".job-tokens summary").click();
  await expect(page.locator(".job-tokens")).toContainText("refinement");
  await page.screenshot({ path: ".runtime-test/ui-job-tokens.png" });
  pass("Job usage shows reported input and output tokens by agent and stage");
  await page.locator(".job-comparison > summary").click();
  await expect(page.getByRole("table", { name: "Job comparison" })).toBeVisible();
  await expect(page.getByRole("table", { name: "Job comparison" })).toContainText("Input tokens");
  await page.getByRole("table", { name: "Job comparison" }).locator("select").first().selectOption("pass");
  await expect(page.getByRole("table", { name: "Job comparison" }).locator("select").first()).toHaveValue("pass");
  await page.screenshot({ path: ".runtime-test/ui-job-comparison.png" });
  pass("Historical jobs compare reported usage and keep manual outcome checks separate");
  await page.locator(".job-comparison > summary").click();
  const finalReport = page
    .locator(".pane-report")
    .filter({ hasText: /Final report/i });
  await expect(finalReport).toBeVisible();
  await expect(finalReport).toContainText(
    "Lead 1/1 responded · Individual review 2/2 responded",
  );
  await page.screenshot({ path: ".runtime-test/ui-report-participation.png" });
  pass(
    "Real UI runs lead → parallel review → one correction → recheck → conference → report",
  );
  await page.getByText("Changes from this run", { exact: true }).click();
  await page
    .getByRole("button", { name: /fixture-implementation.txt Modified/ })
    .click();
  const diff = page.getByLabel("File diff", { exact: true });
  await expect(diff).toContainText("-before this run");
  await expect(diff).toContainText("+corrected");
  await page.screenshot({ path: ".runtime-test/ui-report-diff.png" });
  await page.getByText("Changes from this run", { exact: true }).click();
  pass("The final report opens a diff against the actual pre-job working file");
  await page
    .locator(".agent-pane")
    .first()
    .getByRole("button", { name: "Activity history" })
    .click();
  await expect(page.locator(".activity-log")).toBeVisible();
  await page
    .locator(".agent-pane")
    .first()
    .getByRole("button", { name: "Activity history" })
    .click();
  await page.locator(".split-handle").hover();
  const rect = await page.locator(".split-handle").boundingBox();
  await page.mouse.move(rect.x + 3, rect.y + 20);
  await page.mouse.down();
  await page.mouse.move(rect.x + 70, rect.y + 20);
  await page.mouse.up();
  pass("Split resize and per-agent activity switch work");
  await page
    .locator(".agent-pane")
    .first()
    .getByRole("button", { name: /Read full note/ })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Working notes" }),
  ).toBeVisible();
  await expect(page.locator(".note-full h2")).toHaveText("Fixture result");
  await page.screenshot({ path: ".runtime-test/ui-note.png" });
  await page
    .locator(".note-full")
    .getByRole("link", { name: "main.rs" })
    .click();
  await expect(
    page.getByRole("dialog", { name: "File preview" }),
  ).toBeVisible();
  await expect(page.locator(".highlighted-line")).toContainText(
    "한글 파일 내용",
  );
  assert.equal(
    await page
      .locator(".file-drawer h2")
      .evaluate((el) => getComputedStyle(el).color),
    await page
      .locator(".file-source code")
      .first()
      .evaluate((el) => getComputedStyle(el).color),
    "Dark file title must keep readable contrast",
  );
  await page.screenshot({ path: ".runtime-test/ui-file.png" });
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("dialog", { name: "Working notes" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  pass(
    "Full notes render Markdown and local links open the correct file and line",
  );
  await page.getByRole("button", { name: "Conversation", exact: true }).click();
  await expect(page.locator(".conversation")).toBeVisible();
  await page.getByRole("button", { name: "Split view", exact: true }).click();
  pass("Conversation and split view switch separately");
  await page.screenshot({ path: ".runtime-test/ui-split.png" });
  await page.route("**/v1/state*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.limits.claude = {
      status: "ok",
      windows: [
        { label: "5 hours", used: 44, reset: Date.now() / 1000 + 3600 },
        { label: "Weekly", used: 79, reset: Date.now() / 1000 + 86400 },
      ],
      source: "Test fixture",
    };
    data.settings.agent_profiles = Array.from({ length: 4 }, (_, i) => ({
      name: `claude-quota-${i}`,
      config_dir: project,
      display_name: `Claude account ${i + 1}`,
    }));
    for (const profile of data.settings.agent_profiles)
      data.agent_labels = {
        ...data.agent_labels,
        [profile.name]: profile.display_name,
      };
    data.limits["claude-quota-0"] = { status: "cli_only" };
    const report = data.messages.findLast((m) => m.role === "council");
    report.text =
      "# Scrollable review\n\n" +
      "- **Changes:** Added the health response.\n" +
      "- **Verification:** Claude Code 2 ran the tests.\n" +
      "- **Review:** Optional suggestions deferred.\n\n" +
      "| File | Finding |\n| --- | --- |\n" +
      Array.from(
        { length: 80 },
        (_, i) => `| File ${i} | Reviewed item ${i} |`,
      ).join("\n");
    await route.fulfill({ response, json: data });
  });
  await page.reload();
  await expect(
    page.locator(".quota-strip").getByRole("button", { name: /Claude Code/ }),
  ).toContainText("79%");
  await page.locator(".usage-toggle").click();
  const usage = page.getByRole("region", { name: "Account usage" });
  await expect(usage.locator(".usage-agent-heading")).toHaveCount(10);
  await expect(usage.locator(".usage-detail")).toHaveCount(0);
  await expect(
    usage.getByRole("button", { name: /Claude Code/ }),
  ).toContainText("79%");
  await expect(
    usage.getByRole("button", { name: /Claude account 1/ }),
  ).toContainText("Awaiting CLI");
  const reading = usage
    .getByRole("button", { name: /Claude Code/ })
    .locator(".usage-reading");
  const meter = await reading.locator(".window-meter").boundingBox();
  const rate = await reading.locator("strong").boundingBox();
  assert.ok(meter && rate);
  assert.ok(
    Math.abs(meter.y + meter.height / 2 - rate.y - rate.height / 2) < 2,
  );
  await page.screenshot({ path: ".runtime-test/ui-usage-overview.png" });
  await usage.getByRole("button", { name: /Claude account 1/ }).click();
  await expect(usage.locator(".usage-detail")).toContainText(
    "during a run with this account",
  );
  await usage.getByRole("button", { name: "Close usage" }).click();
  pass("Ten accounts use compact rows and only one detail is expanded");
  await page
    .locator(".quota-strip")
    .getByRole("button", { name: /Claude Code/ })
    .click();
  await expect(
    page
      .locator(".usage-agent")
      .filter({ hasText: "Claude Code" })
      .locator(".usage-detail"),
  ).toBeVisible();
  await expect(page.locator(".usage-detail")).toContainText("44% used");
  await expect(page.locator(".usage-detail")).toContainText("79% used");
  pass(
    "Account quota and direct agent drill-down are distinct from project tokens",
  );
  await page.screenshot({ path: ".runtime-test/ui-usage.png" });
  await page.keyboard.press("Escape");
  await page.locator(".dismiss").click({ force: true });
  const reportPane = page
    .locator(".pane-report")
    .filter({ hasText: "Scrollable review" });
  const reportScroll = reportPane.locator("..");
  await expect(
    reportPane.getByRole("heading", { name: "Scrollable review" }),
  ).toBeInViewport();
  await expect(
    reportPane.getByText("Verification:", { exact: true }),
  ).toBeInViewport();
  assert.equal(await reportScroll.evaluate((el) => el.scrollTop), 0);
  await page.screenshot({ path: ".runtime-test/ui-report-summary.png" });
  pass("A long final report opens at its summary");
  await reportScroll.evaluate((el) => {
    el.scrollTop = 250;
  });
  await reportPane.getByRole("cell", { name: "File 9", exact: true }).hover();
  const beforeScroll = await reportScroll.evaluate((el) => el.scrollTop);
  await page.mouse.wheel(0, -120);
  await expect
    .poll(() => reportScroll.evaluate((el) => el.scrollTop))
    .toBeLessThan(beforeScroll);
  pass("Wheel over a Markdown table scrolls its report pane upward");
  await page.unroute("**/v1/state*");
  await page.setViewportSize({ width: 680, height: 540 });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const modal = await page.getByRole("dialog").boundingBox();
  assert.ok(
    modal.x >= 0 &&
      modal.y >= 0 &&
      modal.x + modal.width <= 680 &&
      modal.y + modal.height <= 540,
  );
  await expect(
    page.getByRole("button", { name: "Save changes", exact: true }),
  ).toBeVisible();
  pass("Small viewport keeps modal and save controls in bounds");
  await page.screenshot({ path: ".runtime-test/ui-small-settings.png" });
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.locator(".agent-pane select").last().selectOption("council");
  await req("/jobs", {
    request: "ASK_FOR_DIRECTION",
    request_id: "ui-clarification",
  });
  await expect(
    page.getByRole("region", { name: "Council progress" }),
  ).toContainText("Your answer will guide the next step", { timeout: 15000 });
  await expect(page.locator(".job-badge")).toContainText("Your input");
  await expect(
    page
      .locator(".agent-pane")
      .last()
      .locator(".pane-report")
      .getByText("Should this use SQLite or PostgreSQL?", { exact: true }),
  ).toBeVisible();
  pass(
    "Clarifications remain visible in the council pane and ask for input without extra review rounds",
  );
  await req("/jobs", {
    request: "COMPACT_REPORT_FIXTURE Summarize in one sentence.",
    request_id: "ui-compact-report",
  });
  const shortReport = page.locator(".agent-pane").last();
  const reviewDetails = shortReport.getByText("Review details", {
    exact: true,
  });
  const supportingEvidence = shortReport.getByText(
    "The reviewer checked the file.",
    { exact: false },
  );
  await expect(
    shortReport.getByText("The status changed to ready.", { exact: true }),
  ).toBeVisible({ timeout: 15000 });
  await expect(reviewDetails).toBeVisible();
  await expect(supportingEvidence).toBeHidden();
  await page.screenshot({ path: ".runtime-test/ui-compact-report.png" });
  await reviewDetails.click();
  await expect(supportingEvidence).toBeVisible();
  pass(
    "Short requests show the answer first and expand the review evidence on demand",
  );
  await req(
    "/settings",
    {
      ...(await req("/state")).settings,
      coder: "claude",
      workers: [],
      execution_mode: "review",
      permissions: "coder",
      reviewers: [],
    },
    "PUT",
  );
  await page.reload();
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await page
    .getByRole("combobox", { name: "Execution mode" })
    .selectOption("delegate");
  const workers = page.locator(".worker-team");
  await workers
    .locator("button")
    .filter({ has: page.getByText("Grok", { exact: true }) })
    .click();
  await workers
    .locator("button")
    .filter({ has: page.getByText("Codex", { exact: true }) })
    .click();
  await page.screenshot({ path: ".runtime-test/ui-delegation-settings.png" });
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Agent team", exact: true }),
  ).toBeHidden();
  await expect
    .poll(async () => (await req("/state")).settings.workers)
    .toEqual(["grok", "codex"]);
  writeFileSync(join(project, "fixture-gate-path.txt"), project);
  await page.locator(".composer textarea").fill("DELEGATE_WAIT");
  await page.locator(".composer textarea").press("Enter");
  const plan = page.locator(".delegation-plan");
  await expect(plan).toContainText("Grok · Running", { timeout: 15000 });
  await expect(plan).toContainText("Codex · Waiting");
  await page.reload();
  await expect(plan).toContainText("Grok · Running");
  await page.setViewportSize({ width: 1180, height: 900 });
  await page.screenshot({ path: ".runtime-test/ui-delegation.png" });
  writeFileSync(join(project, "release-delegation.txt"), "continue");
  await expect(
    page.getByRole("region", { name: "Council progress" }),
  ).toContainText("Ready for your next step", { timeout: 20000 });
  await expect(plan).toContainText("Grok · Applied");
  await expect(plan).toContainText("Codex · Applied");
  assert.match(
    readFileSync(join(project, "README.md"), "utf8"),
    /Updated by Grok/,
  );
  assert.match(
    readFileSync(join(project, "WORKER_TEST.md"), "utf8"),
    /Verified by Codex/,
  );
  pass(
    "Delegation settings persist, assignments survive reload, and sequential workers produce the requested files",
  );
  await page.locator(".composer textarea").fill("DELEGATE_PARALLEL_UI");
  await page.locator(".composer textarea").press("Enter");
  await expect(plan).toContainText("Grok · Running", { timeout: 15000 });
  await expect(plan).toContainText("Codex · Running");
  await expect(plan).toContainText("Grok · Waiting");
  await expect(page.locator(".workflow-count")).toContainText("0/3");
  assert.ok(!existsSync(join(project, "PARALLEL_A.md")));
  await page.reload();
  await expect(plan).toContainText("Codex · Running");
  await expect(plan).toContainText("Grok · Running");
  await page.screenshot({ path: ".runtime-test/ui-delegation-parallel.png" });
  writeFileSync(join(project, "release-parallel.txt"), "continue");
  await expect(page.getByRole("region", { name: "Council progress" })).toContainText("Ready for your next step", { timeout: 20000 });
  await expect(plan).toContainText("Codex · Applied");
  assert.ok(existsSync(join(project, "PARALLEL_C.md")));
  pass("Independent workers run together in separate copies, preserve progress on reload, apply in order and release dependent work");
  const vanished = join(root, "vanished-project"),
    replacement = join(root, "replacement-project");
  mkdirSync(vanished);
  mkdirSync(replacement);
  await req(
    "/settings",
    { ...(await req("/state")).settings, folder: vanished },
    "PUT",
  );
  await page.reload();
  const recoveryInput = page.locator(".composer textarea");
  await recoveryInput.fill("사라진 프로젝트의 초안");
  await expect
    .poll(async () => (await req("/state")).draft)
    .toBe("사라진 프로젝트의 초안");
  rmdirSync(vanished);
  await page.reload();
  await expect(page.locator(".project-unavailable")).toContainText(
    "project folder is unavailable",
  );
  await expect(recoveryInput).toHaveValue("사라진 프로젝트의 초안");
  await recoveryInput.fill("사라진 프로젝트의 수정된 초안");
  await expect
    .poll(async () => (await req("/state")).draft)
    .toBe("사라진 프로젝트의 수정된 초안");
  await page.screenshot({ path: ".runtime-test/ui-missing-project.png" });
  page.once("dialog", (dialog) => dialog.accept(replacement));
  await page.locator(".breadcrumb").click();
  await expect
    .poll(async () => {
      const folder = (await req("/state")).settings.folder;
      return existsSync(folder) ? realpathSync.native(folder).toLowerCase() : null;
    })
    .toBe(realpathSync.native(replacement).toLowerCase());
  await expect(page.locator(".project-unavailable")).toHaveCount(0);
  await expect(page.locator(".error-banner")).toHaveCount(0);
  await expect(recoveryInput).toHaveValue("");
  mkdirSync(vanished);
  page.once("dialog", (dialog) => dialog.accept(vanished));
  await page.locator(".breadcrumb").click();
  await expect(recoveryInput).toHaveValue("사라진 프로젝트의 수정된 초안");
  await page.screenshot({ path: ".runtime-test/ui-project-recovered.png" });
  pass(
    "A deleted project's draft survives typing, reload and choosing another existing folder; restoring the folder restores its draft",
  );
  await req("/settings", { ...(await req("/state")).settings, folder: project, coder: "claude", reviewers: ["codex", "grok"], workers: [], execution_mode: "review" }, "PUT");
  await page.reload();
  for (const mode of ["repeat", "compact"]) {
    writeFileSync(join(project, "measure.txt"), "before\n".repeat(250));
    await page.getByLabel("Evidence transfer mode").selectOption(mode);
    await page.locator(".evidence-mode input[type=checkbox]").check();
    await page.locator(".composer textarea").fill("MEASURE_EVIDENCE");
    await page.locator(".composer textarea").press("Enter");
    await expect.poll(async () => { const job = (await req("/state")).job; return job?.request === "MEASURE_EVIDENCE" && job.evidence_mode === mode ? job.status : "pending"; }, { timeout: 15000 }).toBe("done");
  }
  await page.locator(".job-comparison > summary").click();
  await expect(page.getByRole("table", { name: "Job comparison" })).toBeVisible();
  await expect(page.getByRole("table", { name: "Job comparison" })).toContainText("Repeat");
  await expect(page.getByRole("table", { name: "Job comparison" })).toContainText("Compact");
  for (const assessment of await page.getByRole("table", { name: "Job comparison" }).locator("select").all()) await assessment.selectOption("pass");
  await expect(page.locator(".job-comparison-result")).toContainText("Observed total input-token difference");
  await expect(page.locator(".job-comparison-result")).toContainText("Changed discussion stage");
  await page.locator(".job-comparison-stages summary").click();
  await expect(page.getByRole("table", { name: "Stage comparison" })).toContainText("discussion");
  await page.screenshot({ path: ".runtime-test/ui-ab-comparison.png" });
  pass("A/B comparison accepts only matched fresh-context jobs and separates prompt size from reported tokens");
  const otherProject = join(root, "other-project");
  mkdirSync(otherProject);
  let held;
  const slowRefresh = new Promise((resolve) => (held = resolve));
  let release;
  const released = new Promise((resolve) => (release = resolve));
  let first = true;
  await page.route("**/v1/state*", async (route) => {
    const response = await route.fetch();
    if (first) {
      first = false;
      held();
      await released;
    }
    await route.fulfill({ response });
  });
  await req("/jobs", { request: "SLOW_REFRESH", request_id: "slow-refresh" });
  await slowRefresh;
  await expect
    .poll(async () => (await req("/state")).job.status, { timeout: 15000 })
    .toBe("done");
  await pause(500);
  page.once("dialog", (dialog) => dialog.accept(otherProject));
  await page.locator(".breadcrumb").click();
  await expect(page.locator(".breadcrumb")).toContainText("other-project");
  release();
  await pause(500);
  await expect(page.locator(".breadcrumb")).toContainText("other-project");
  await page.unroute("**/v1/state*");
  pass("A slow refresh cannot bring back the previously open project");
  await req("/settings", { ...(await req("/state")).settings, folder: project }, "PUT");
  const whole = (await req("/state")).messages;
  await page.route("**/v1/state?history=200", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.earlier_messages = json.messages.length - 2;
    json.messages = json.messages.slice(-2);
    await route.fulfill({ response, json });
  });
  await page.reload();
  await page.getByRole("button", { name: "Conversation", exact: true }).click();
  const shown = page.locator(".conversation .user-message, .conversation .assistant-message");
  await expect(shown).toHaveCount(2);
  await page
    .getByRole("button", { name: `Show earlier messages (${whole.length - 2})` })
    .click();
  await expect(shown).toHaveCount(whole.length);
  await expect(page.locator(".earlier-messages")).toHaveCount(0);
  assert.ok(
    await page.locator(".conversation").evaluate((node) => node.scrollTop > 0),
    "Loading earlier messages moved the reading position",
  );
  await page.unroute("**/v1/state?history=200");
  pass("Earlier messages load on request without moving the reading position");
  assert.deepEqual(errors, [], "Unexpected browser exceptions");
  pass("No unhandled browser errors");
  console.log(`${checks} UI checks passed`);
} catch (error) {
  if (browser) {
    const pages = browser.contexts().flatMap((c) => c.pages());
    if (pages[0])
      await pages[0].screenshot({
        path: ".runtime-test/ui-failure.png",
        fullPage: true,
      });
  }
  throw error;
} finally {
  await browser?.close();
  web?.kill();
  if (existsSync(join(data, "runtime.json"))) {
    try {
      const r = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
      process.kill(r.pid);
    } catch {}
  }
  await pause(400);
  assert.ok(root.startsWith(join(tmpdir(), "council-ui-test-")));
  rmSync(root, { recursive: true, force: true });
}
