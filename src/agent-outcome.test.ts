import { expect, it } from "vitest";
import { agentIssue } from "./agent-outcome";
import type { Activity, Job } from "./types";

const job = { id: "j", status: "failed" } as Job;
const event = (id: number, agent: string, kind: string, text: string, stage: string, data: unknown = null) => ({id, job:"j", agent, kind, text, stage, data}) as Activity;
it("recovers a historical peer cancellation from error-only events", () => {
  const entries = [event(1,"claude","error","Worker reported an incomplete assignment", "delegate:1"), event(2,"grok","phase","Failed","delegate:2"), event(3,"grok","error","Cancelled. Local working copy: tmp", "delegate:2")];
  expect(agentIssue(entries, job, "grok")).toMatchObject({reason:"peer_failure",causeAgent:"claude",causeTask:1});
  expect(agentIssue(entries, {...job, status:"cancelled"}, "grok")?.reason).toBe("cancelled");
});
it("uses recorded reasons and does not revive errors after a later success", () => {
  const entries = [event(1,"grok","phase","Stopped","delegate:2"),event(2,"grok","error","Stopped by peer", "delegate:2",{reason:"peer_failure",cause_task:1,cause_agent:"claude"})];
  expect(agentIssue(entries, job, "grok")?.causeTask).toBe(1);
  expect(agentIssue([...entries,event(3,"grok","phase","Done","delegate:5")], job,"grok")).toBeUndefined();
  expect(agentIssue([event(1,"other-job","phase","Failed","work")],job,"grok")).toBeUndefined();
});
