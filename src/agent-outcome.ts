import type { Activity, Job } from "./types";

// Older hosts persisted worker errors only as events. Keep those runs readable
// without rewriting their history or mistaking a stopped peer for a CLI failure.
export function agentIssue(events: Activity[], job: Job | null, agent: string, stage?: string) {
  if (!job) return undefined;
  const current = events.filter((e) => e.job === job.id);
  const phase = current.filter((e) => e.agent === agent && e.kind === "phase" && (!stage || e.stage === stage)).at(-1);
  if (!phase || !["Failed", "Blocked", "Stopped", "Not applied"].includes(phase.text)) return undefined;
  const event = current.filter((e) => e.agent === agent && e.kind === "error" && e.stage === phase.stage).at(-1);
  if (!event) return undefined;
  const data = event.data as { reason?: string; cause_agent?: string; cause_task?: number } | null;
  const cancelled = /^(Cancelled|Local working copy.*: Cancelled)/i.test(event.text);
  const cause = cancelled && job.status === "failed" && phase.stage.startsWith("delegate:")
    ? current.find((e) => e.kind === "error" && e.agent !== agent && e.stage.startsWith("delegate:") && !/^Cancelled/i.test(e.text))
    : undefined;
  const reason = data?.reason || (cause ? "peer_failure" : cancelled ? "cancelled" : phase.text === "Blocked" ? "blocked" : "failed");
  return { event, reason, causeAgent: data?.cause_agent || cause?.agent,
    causeTask: data?.cause_task || (cause ? Number(cause.stage.split(":")[1]) : undefined) };
}

export const terminalPhases = ["Done", "Failed", "Blocked", "Stopped", "Not applied"];
