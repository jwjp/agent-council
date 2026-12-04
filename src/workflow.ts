import type { Activity, Job, Settings } from "./types";
import { terminalPhases } from "./agent-outcome";

const order = [
  "work",
  "review",
  "refinement",
  "verification",
  "discussion",
  "report",
];
export function workflowProgress(
  job: Job,
  events: Activity[],
  settings: Pick<Settings, "coder" | "reviewers">,
) {
  const current = events.filter((e) => e.job === job.id);
  const plan = current.find((e) => e.kind === "delegation_plan")?.data as
    { tasks?: unknown[]; action?: string } | undefined;
  const assignments = (plan?.tasks || []).map((_, i) => `delegate:${i + 1}`);
  const parallel = current.some((e) => e.kind === "workflow" && e.stage === "delegation");
  const taskSteps = parallel ? ["delegation"] : assignments;
  const runOrder = ["plan", ...taskSteps, "integration", ...order];
  const flow = current.filter((e) => e.kind === "workflow").at(-1);
  const stage =
    flow?.stage ||
    current.filter((e) => e.kind === "phase").at(-1)?.stage ||
    "work";
  const expected =
    stage === "work" || stage === "refinement"
      ? ([settings.coder].filter(Boolean) as string[])
      : stage === "report"
        ? []
        : stage === "review" || stage === "verification"
          ? settings.reviewers
          : ([settings.coder, ...settings.reviewers].filter(
              Boolean,
            ) as string[]);
  const data = flow?.data as { participants?: unknown } | null;
  const members = Array.isArray(data?.participants)
    ? data.participants.filter((a): a is string => typeof a === "string")
    : expected;
  const latest = new Map(
    current
      .filter((e) => e.kind === "phase" && e.stage === stage)
      .map((e) => [e.agent, e.text]),
  );
  const taskPhases = assignments.map((s) => current.filter((e) => e.kind === "phase" && e.stage === s).at(-1)?.text);
  const completed = stage === "delegation" ? taskPhases.filter((s) => terminalPhases.includes(s || "")).length : members.filter((a) =>
    terminalPhases.includes(latest.get(a) || ""),
  ).length;
  const failed = stage === "delegation" ? taskPhases.filter((s) => s === "Failed" || s === "Blocked").length : members.filter((a) => ["Failed", "Blocked"].includes(latest.get(a) || "")).length;
  const observed = new Set(
    current
      .filter((e) => ["workflow", "phase"].includes(e.kind))
      .map((e) => e.stage),
  );
  const planned = new Set([
    ...taskSteps,
    ...(assignments.length ? ["integration"] : []),
    ...(settings.coder &&
    !assignments.length &&
    !["answer", "question"].includes(plan?.action || "")
      ? ["work"]
      : []),
    ...(settings.reviewers.length
      ? [
          "review",
          ...(settings.reviewers.length + Number(!!settings.coder) > 1
            ? ["discussion"]
            : []),
          "report",
        ]
      : []),
    ...observed,
  ]);
  const steps =
    stage === "question"
      ? [observed.has("plan") ? "plan" : "work", "question"]
      : runOrder.filter(
          (s) =>
            planned.has(s) &&
            (observed.has(s) || runOrder.indexOf(s) >= runOrder.indexOf(stage)),
        );
  return {
    stage,
    members,
    completed,
    failed,
    steps,
    running: job.status === "running",
    issues: current.some((e) => e.kind === "error"),
  };
}
