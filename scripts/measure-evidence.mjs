// Runs one small real-CLI A/B pair in a disposable project and runtime profile.
// Usage: node scripts/measure-evidence.mjs [--lead codex] [--reviewer claude]
//        [--settings-data DIRECTORY] [--host EXE] [--report FILE]
//        [--order repeat,compact|compact,repeat]
import { DatabaseSync } from "node:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { runtimeRevision } from "./host-paths.mjs";

const options = new Map();
for (let i = 2; i < process.argv.length; i += 2) {
  if (!process.argv[i]?.startsWith("--") || !process.argv[i + 1]) throw new Error("Use --lead, --reviewer, --settings-data, --host, --report or --order with a value.");
  options.set(process.argv[i].slice(2), process.argv[i + 1]);
}
for (const name of options.keys()) if (!["lead", "reviewer", "settings-data", "host", "report", "order"].includes(name)) throw new Error(`Unknown option: ${name}`);
const lead = options.get("lead") || "codex";
const reviewer = options.get("reviewer") || "claude";
const order = (options.get("order") || "repeat,compact").split(",");
if (lead === reviewer) throw new Error("Lead and reviewer must differ.");
if (order.length !== 2 || !order.includes("repeat") || !order.includes("compact")) throw new Error("Order must include repeat and compact once each.");
const sourceData = resolve(options.get("settings-data") || join(process.env.LOCALAPPDATA || "", "AgentCouncil"));
const database = new DatabaseSync(join(sourceData, "council.sqlite3"), { readOnly: true });
const row = database.prepare("SELECT value FROM kv WHERE key='settings'").get();
database.close();
if (!row) throw new Error("No saved settings in the selected data directory.");
const saved = JSON.parse(row.value);
const selected = new Set(["codex", "claude", "agy", "grok", "agent", "gemini", ...(saved.agent_profiles || []).map((profile) => profile.name)]);
if (!selected.has(lead) || !selected.has(reviewer)) throw new Error("Select installed agent IDs from the saved settings.");

const hostExe = resolve(options.get("host") || `src-tauri/target/debug/CouncilHost${process.platform === "win32" ? ".exe" : ""}`);
if (!existsSync(hostExe)) throw new Error("Build the current debug CouncilHost first.");
const reportPath = resolve(options.get("report") || ".runtime-test/ab-live.json");
const root = mkdtempSync(join(tmpdir(), "council-ab-"));
const project = join(root, "project");
const data = join(root, "data");
const request = "Update only records.mjs so all 80 records have state 'ready'. Run node verify.mjs. Do not edit verify.mjs. Report the changed file and test result.";
const verifier = "import { records } from './records.mjs';\nif (records.length !== 80 || records.some((item) => item.state !== 'ready')) throw Error('Expected 80 ready records');\nconsole.log('80 ready records verified');\n";
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let host;
let runtime;

function resetProject() {
  const target = resolve(project);
  if (!target.startsWith(resolve(root) + sep) || !root.startsWith(join(tmpdir(), "council-ab-"))) throw new Error("Refusing to clear an unexpected project path.");
  if (!existsSync(target)) mkdirSync(target);
  else if (readdirSync(target).some((name) => !["records.mjs", "verify.mjs"].includes(name))) throw new Error("The previous run created unexpected files; stopping before resetting the example.");
  const records = Array.from({ length: 80 }, (_, index) => `  { id: ${index + 1}, state: "pending" },`).join("\n");
  writeFileSync(join(target, "records.mjs"), `export const records = [\n${records}\n];\n`);
  writeFileSync(join(target, "verify.mjs"), verifier);
}
function clearOwned(path) {
  if (!resolve(path).startsWith(resolve(root) + sep) && resolve(path) !== resolve(root)) throw new Error("Refusing to clean outside the owned temporary directory.");
  for (const name of readdirSync(path)) {
    const child = join(path, name);
    if (lstatSync(child).isDirectory()) clearOwned(child);
    else unlinkSync(child);
  }
  rmdirSync(path);
}
async function call(path, body, method = "GET") {
  const response = await fetch(runtime.url + "/v1" + path, { method, headers: { Authorization: `Bearer ${runtime.token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
  const value = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${value.error || response.status}`);
  return value;
}
function totals(usage) {
  return usage.reduce((sum, row) => ({ input: sum.input + row.input_tokens, output: sum.output + row.output_tokens, prompt_chars: sum.prompt_chars + (row.prompt_chars || 0), cache_read: sum.cache_read + (row.cache_read_input_tokens || 0) }), { input: 0, output: 0, prompt_chars: 0, cache_read: 0 });
}
function stageTotals(usage, stage) { return totals(usage.filter((row) => row.stage === stage)); }
try {
  resetProject();
  mkdirSync(data);
  writeFileSync(join(data, "settings.json"), JSON.stringify({ ...saved, folder: project, coder: lead, reviewers: [reviewer], workers: [], execution_mode: "review", references: [], draft: "" }));
  host = spawn(hostExe, ["--serve"], { env: { ...process.env, AGENT_COUNCIL_DATA: data }, windowsHide: true, stdio: "ignore" });
  for (let i = 0; i < 100 && !existsSync(join(data, "runtime.json")); i++) await pause(100);
  if (!existsSync(join(data, "runtime.json"))) throw new Error("The isolated host did not start.");
  runtime = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  if (runtime.revision !== runtimeRevision) throw new Error("The isolated host executable has the wrong runtime revision.");
  if (new URL(runtime.url).hostname !== "127.0.0.1") throw new Error("The isolated host is not loopback-only.");
  const results = [];
  for (const mode of order) {
    resetProject();
    const job = await call("/jobs", { request, request_id: randomUUID(), evidence_mode: mode, fresh_context: true }, "POST");
    let finished;
    for (let i = 0; i < 1800; i++) {
      await pause(1000);
      finished = (await call(`/jobs/${job.id}/efficiency`)).job;
      if (finished.status !== "running") break;
    }
    if (finished?.status === "running") {
      await call(`/jobs/${job.id}/cancel`, {}, "POST");
      throw new Error(`Timed out waiting for the ${mode} job.`);
    }
    const details = await call(`/jobs/${job.id}/efficiency`);
    const changes = await call(`/jobs/${job.id}/changes`);
    const check = spawnSync(process.execPath, ["verify.mjs"], { cwd: project, encoding: "utf8", timeout: 15000 });
    const changedPaths = changes?.files?.map((file) => file.path) || [];
    const checkPassed = check.status === 0 && existsSync(join(project, "verify.mjs")) && readFileSync(join(project, "verify.mjs"), "utf8") === verifier && changedPaths.length === 1 && changedPaths[0] === "records.mjs";
    results.push({ mode, job_id: job.id, status: details.job.status, setup_hash: details.job.setup_hash, baseline_hash: details.job.baseline_hash, baseline_skipped: details.job.baseline_skipped, changed_paths: changedPaths, check_passed: checkPassed, review_process: details.review_process, totals: totals(details.usage), usage: details.usage });
    if (details.job.status !== "done" || check.status !== 0) break;
  }
  const repeat = results.find((run) => run.mode === "repeat");
  const compact = results.find((run) => run.mode === "compact");
  const sameSetup = !!repeat && !!compact && repeat.setup_hash === compact.setup_hash && repeat.baseline_hash && repeat.baseline_hash === compact.baseline_hash && repeat.baseline_skipped === 0 && compact.baseline_skipped === 0;
  const expected = [`${lead}:work`, `${reviewer}:review`, `${lead}:discussion`, `${reviewer}:discussion`, `${lead}:report`];
  const completeUsage = [repeat, compact].every((run) => run && expected.every((key) => run.usage.some((row) => `${row.agent}:${row.stage}` === key)));
  const observed = sameSetup && completeUsage && repeat.check_passed && compact.check_passed && repeat.totals.input > 0 ? 100 * (repeat.totals.input - compact.totals.input) / repeat.totals.input : null;
  const discussion = repeat && compact ? { repeat: stageTotals(repeat.usage, "discussion"), compact: stageTotals(compact.usage, "discussion") } : null;
  const report = { kind: "real-cli-single-pair", order, request, team: { lead, reviewer }, same_bounded_baseline_and_setup: !!sameSetup, required_usage_rows_present: completeUsage, observed_input_difference_percent: observed, targeted_discussion: discussion, caveat: "One paired run; CLI model versions and provider cache state were not controlled. Bounded baseline hashes omit excluded files. Work/review/report usage can change independently of the evidence mode. This is not a causal savings or cost claim.", runs: results };
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
  process.stdout.write(`A/B report: ${reportPath}\nRepeat: ${repeat?.status || "missing"}, input ${repeat?.totals.input ?? "unknown"}, check ${repeat?.check_passed ? "pass" : "fail"}\nCompact: ${compact?.status || "missing"}, input ${compact?.totals.input ?? "unknown"}, check ${compact?.check_passed ? "pass" : "fail"}\nObserved total input difference: ${observed == null ? "unavailable" : `${observed.toFixed(1)}%`}\nDiscussion input: ${discussion?.repeat.input ?? "unknown"} / ${discussion?.compact.input ?? "unknown"}; prompt characters: ${discussion?.repeat.prompt_chars ?? "unknown"} / ${discussion?.compact.prompt_chars ?? "unknown"}\n`);
} catch (error) {
  process.stderr.write(`A/B run failed: ${error.message}\n`);
  throw error;
} finally {
  if (host && host.exitCode == null && host.signalCode == null) {
    const closed = new Promise((done) => host.once("close", done));
    host.kill();
    await Promise.race([closed, pause(5000)]);
    if (host.exitCode == null && host.signalCode == null) {
      host.kill("SIGKILL");
      await Promise.race([closed, pause(5000)]);
    }
  }
  if (resolve(root).startsWith(resolve(tmpdir()) + sep) && root.startsWith(join(tmpdir(), "council-ab-"))) {
    for (let attempt = 0; attempt < 20 && existsSync(root); attempt++) {
      try { clearOwned(root); }
      catch (error) {
        if (attempt === 19 || !["EBUSY", "EPERM"].includes(error.code)) process.stderr.write(`Owned temporary cleanup needs retry: ${error.message}\n`);
        else await pause(250);
      }
    }
  }
}
