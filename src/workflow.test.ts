import { it, expect } from "vitest";
import { workflowProgress } from "./workflow";
import { compactActivity } from "./companion-state";
import type { Activity, Job, Settings } from "./types";
const job: Job = {
  id: "j",
  folder: "p",
  request: "inspect",
  request_id: "r",
  status: "running",
  time: "",
};
const settings: Pick<Settings, "coder" | "reviewers"> = {
  coder: "claude",
  reviewers: ["codex", "grok"],
};
const event = (
  id: number,
  kind: string,
  agent: string,
  text: string,
  stage = "review",
  data: unknown = null,
): Activity => ({
  id,
  job: "j",
  folder: "p",
  kind,
  agent,
  text,
  stage,
  data,
  time: "",
});
it("counts only observed completions in the current round after a busy tool stream", () => {
  const events = compactActivity([
    event(1, "workflow", "", "review", "review", {
      participants: ["codex", "grok"],
    }),
    event(2, "phase", "codex", "Done"),
    event(3, "phase", "grok", "Reviewing"),
    ...Array.from({ length: 200 }, (_, i) =>
      event(i + 4, "tool", "grok", "Reading"),
    ),
  ]);
  const progress = workflowProgress(job, events, settings);
  expect(progress.completed).toBe(1);
  expect(progress.members).toEqual(["codex", "grok"]);
  expect(progress.failed).toBe(0);
});
it("does not mark an unrun discussion as completed when going straight to synthesis", () => {
  const progress = workflowProgress(
    { ...job, status: "done" },
    [
      event(1, "workflow", "", "review", "review", {
        participants: ["codex", "grok"],
      }),
      event(2, "workflow", "", "report", "report", {
        participants: ["claude"],
      }),
    ],
    settings,
  );
  expect(progress.steps).toEqual(["review", "report"]);
});
it("keeps a clarification distinct from a finished review workflow", () => {
  const progress = workflowProgress(
    { ...job, status: "done" },
    [
      event(1, "workflow", "", "work", "work", { participants: ["claude"] }),
      event(2, "workflow", "", "question", "question", {
        participants: ["claude"],
      }),
    ],
    settings,
  );
  expect(progress.stage).toBe("question");
  expect(progress.steps).toEqual(["work", "question"]);
});

it("retains delegation assignments and counts repeated worker tasks independently", () => {
  const entries = compactActivity([
    event(1, "workflow", "", "plan", "plan", { participants: ["claude"] }),
    event(2, "delegation_plan", "claude", "Two tasks", "plan", {
      summary: "Two tasks",
      tasks: [{ agent: "grok" }, { agent: "grok" }],
    }),
    event(3, "workflow", "", "delegate:1", "delegate:1", {
      participants: ["grok"],
    }),
    event(4, "phase", "grok", "Done", "delegate:1"),
    event(5, "workflow", "", "delegate:2", "delegate:2", {
      participants: ["grok"],
    }),
    event(6, "phase", "grok", "Working", "delegate:2"),
    ...Array.from({ length: 220 }, (_, i) =>
      event(i + 7, "tool", "grok", "Read", "delegate:2"),
    ),
  ]);
  expect(entries.some((e) => e.kind === "delegation_plan")).toBe(true);
  const flow = workflowProgress(job, entries, settings);
  expect(flow.completed).toBe(0);
  expect(flow.stage).toBe("delegate:2");
  expect(flow.steps).toContain("integration");
  expect(flow.steps).not.toContain("work");
  expect(flow.steps.indexOf("delegate:1")).toBeLessThan(
    flow.steps.indexOf("delegate:2"),
  );
});

it("counts merged tasks separately from completed CLIs during parallel delegation", () => {
  const entries = [
    event(1, "delegation_plan", "claude", "Independent work", "plan", {tasks: [{agent:"grok"}, {agent:"codex"}, {agent:"grok"}]}),
    event(2, "workflow", "", "delegation", "delegation", {participants:["grok", "codex", "grok"]}),
    event(3, "phase", "grok", "Done", "delegate:1"),
    event(4, "phase", "codex", "Awaiting merge", "delegate:2"),
    event(5, "phase", "grok", "Working", "delegate:3"),
  ];
  const flow = workflowProgress(job, entries, settings);
  expect(flow.stage).toBe("delegation");
  expect(flow.completed).toBe(1);
  expect(flow.members).toHaveLength(3);
  expect(flow.steps).toEqual(["delegation", "integration", "review", "discussion", "report"]);
});
