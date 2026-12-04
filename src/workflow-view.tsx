import type { Activity, Job, Settings } from "./types";
import { workflowProgress } from "./workflow";
import { agentIssue } from "./agent-outcome";
import "./workflow.css";
import { agentName } from "./types";

export function WorkflowProgress({
  job,
  events,
  settings,
  labels,
  t,
  collapsePlan = false,
}: {
  job: Job | null;
  events: Activity[];
  settings: Pick<Settings, "coder" | "reviewers">;
  labels?: Record<string, string>;
  t: (en: string, ko: string) => string;
  collapsePlan?: boolean;
}) {
  if (!job) return null;
  const flow = workflowProgress(job, events, settings);
  const plan = events.find(
    (e) => e.job === job.id && e.kind === "delegation_plan",
  )?.data as
    | {
        summary: string;
        tasks: { agent: string; instruction: string; files: string[]; depends_on?: number[] }[];
      }
    | undefined;
  const label: Record<string, string> = {
    plan: t("Plan", "계획"),
    delegation: t("Tasks", "위임 작업"),
    integration: t("Integrate", "통합·확인"),
    ...Object.fromEntries(
      (plan?.tasks || []).map((_, i) => [
        `delegate:${i + 1}`,
        `${t("Task", "위임")} ${i + 1}`,
      ]),
    ),
    work: t("Work", "작업"),
    review: t("Review", "검토"),
    refinement: t("Improve", "의견 반영"),
    verification: t("Recheck", "재검토"),
    discussion: t("Discuss", "의견 비교"),
    report: t("Synthesize", "최종 정리"),
    question: t("Your input", "답변 대기"),
  };
  const titles: Record<string, string> = {
    delegation: t("Running independent tasks in separate working copies · up to 2 at once", "별도 작업 폴더에서 독립 작업 실행 · 최대 2개 동시 진행"),
    plan: t(
      "Planning the scope and assignments",
      "범위와 작업 분배를 판단하고 있어요",
    ),
    integration: t(
      "Integrating and checking worker results",
      "작업 결과를 통합하고 확인하고 있어요",
    ),
    ...Object.fromEntries(
      (plan?.tasks || []).map((task, i) => [
        `delegate:${i + 1}`,
        `${agentName(task.agent, labels)} · ${t("Task", "위임 작업")} ${i + 1}`,
      ]),
    ),
    work: t("Working on your request", "요청을 살펴보고 있어요"),
    review: t(
      "Gathering independent perspectives",
      "각자의 시선으로 검토하고 있어요",
    ),
    refinement: t(
      "Applying confirmed feedback",
      "확인된 의견을 반영하고 있어요",
    ),
    verification: t(
      "Checking what changed",
      "수정 결과를 다시 확인하고 있어요",
    ),
    discussion: t(
      "Finding the strongest conclusion",
      "의견을 비교해 더 나은 방향을 찾고 있어요",
    ),
    report: t(
      "Bringing the findings together",
      "결과와 근거를 정리하고 있어요",
    ),
  };
  const title =
    flow.stage === "question"
      ? t(
          "Your answer will guide the next step",
          "답변을 주시면 이어서 진행할 수 있어요",
        )
      : flow.running
        ? titles[flow.stage] || titles.work
        : job.status === "done"
          ? flow.issues
            ? t(
                "Finished with some agents unavailable",
                "일부 AI의 확인이 필요한 상태로 마쳤어요",
              )
            : t("Ready for your next step", "다음 대화를 이어갈 준비가 됐어요")
          : job.status === "cancelled"
            ? t("Stopped at your request", "요청에 따라 중지했어요")
            : t("This run needs attention", "진행 기록을 확인해 주세요");
  const index = flow.steps.indexOf(flow.stage);
  return (
    <section
      className="workflow-progress"
      data-running={flow.running}
      data-stage={flow.stage}
      aria-label={t("Council progress", "회의 진행 상황")}
    >
      <div className="workflow-heading" aria-live="polite" aria-atomic="true">
        <span
          className={`workflow-light ${flow.running ? "active" : flow.issues ? "issue" : ""}`}
        />
        <strong>{title}</strong>
        {flow.running && flow.members.length > 0 && (
          <span className="workflow-count">
            {flow.completed}/{flow.members.length} {t("finished", "완료")}
            {flow.failed > 0 &&
              ` · ${flow.failed} ${t("unavailable", "확인 필요")}`}
          </span>
        )}
      </div>
      <ol className="workflow-steps">
        {flow.steps.map((stage, i) => (
          <li
            key={stage}
            data-state={
              stage === flow.stage && flow.running
                ? "active"
                : i < index ||
                    (!flow.running &&
                      job.status === "done" &&
                      flow.stage !== "question")
                  ? "done"
                  : "pending"
            }
            aria-current={stage === flow.stage ? "step" : undefined}
          >
            <span className="workflow-node">{i + 1}</span>
            {label[stage]}
          </li>
        ))}
      </ol>
      {plan && (
        <details className="delegation-plan" open={!collapsePlan && job.status !== "failed"}>
          <summary>{t("Delegation plan", "위임 계획")}</summary>
          <p>{plan.summary}</p>
          <ol>
            {plan.tasks.map((task, i) => {
              const issue = agentIssue(events, job, task.agent, `delegate:${i + 1}`);
              const observedPhase = events
                .filter(
                  (e) =>
                    e.job === job.id &&
                    e.kind === "phase" &&
                    e.stage === `delegate:${i + 1}`,
                )
                .at(-1)?.text;
              const phase = issue?.reason === "peer_failure" ? "Stopped" : observedPhase;
              const status =
                phase === "Done"
                  ? t("Applied", "반영 완료")
                  : phase === "Failed"
                    ? t("Failed", "실패")
                    : phase === "Blocked"
                      ? t("Blocked", "진행 불가")
                    : phase === "Stopped"
                      ? t("Stopped", "중지됨")
                    : phase === "Awaiting merge"
                      ? t("Waiting to apply changes", "변경 반영 대기")
                    : phase === "Not applied"
                      ? t("Not applied", "미반영")
                    : phase
                      ? flow.running
                        ? t("Running", "실행 중")
                        : t("Stopped", "중지")
                      : flow.running
                        ? t("Waiting", "대기")
                        : t("Not run", "미실행");
              return (
                <li key={i}>
                  <strong>
                    {agentName(task.agent, labels)} · {status}
                  </strong>
                  <p>{task.instruction}</p>
                  <small>{task.files.join(", ")}</small>
                  {!!task.depends_on?.length && <small> · {t("After tasks", "선행 작업")} {task.depends_on.join(", ")}</small>}
                </li>
              );
            })}
          </ol>
        </details>
      )}
    </section>
  );
}
