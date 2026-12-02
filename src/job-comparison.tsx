import { useEffect, useState } from "react";
import { api } from "./api";
import type { JobQuality, JobUsage } from "./types";

interface ComparisonJob {
  id: string;
  time: string;
  status: string;
  evidence_mode: "compact" | "repeat";
  fresh_context: boolean;
  setup_hash: string;
  baseline_hash: string | null;
  baseline_skipped: number | null;
  request_excerpt: string;
  request_hash: string;
  usage: JobUsage[];
  review_process: JobQuality;
  change_count: number | null;
  assessment: { result: "unreviewed" | "pass" | "issues"; note: string } | null;
}
const totals = (rows: JobUsage[]) => rows.reduce((sum, row) => ({ input: sum.input + row.input_tokens, output: sum.output + row.output_tokens, cache: sum.cache + (row.cache_read_input_tokens || 0) }), { input: 0, output: 0, cache: 0 });
const reported = (rows: JobUsage[], key: "input" | "output" | "cache") => rows.length && (key !== "cache" || rows.some((row) => row.cache_read_input_tokens != null)) ? totals(rows)[key].toLocaleString() : "—";
const promptChars = (rows: JobUsage[]) => rows.length && rows.every((row) => row.prompt_chars != null) ? rows.reduce((sum, row) => sum + (row.prompt_chars || 0), 0).toLocaleString() : "—";
const stageInput = (rows: JobUsage[], stage: string) => rows.filter((row) => row.stage === stage).reduce((sum, row) => sum + row.input_tokens, 0);
const stageChars = (rows: JobUsage[], stage: string) => rows.filter((row) => row.stage === stage).reduce((sum, row) => sum + (row.prompt_chars || 0), 0);

export function JobComparison({ folder, jobId, ko }: { folder: string; jobId?: string; ko: boolean }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<ComparisonJob[] | null>(null);
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [error, setError] = useState("");
  useEffect(() => { setRows(null); setFirst(""); setSecond(""); }, [folder, jobId]);
  useEffect(() => {
    if (!open || rows) return;
    let live = true;
    void api<ComparisonJob[]>("/jobs/efficiency").then((value) => {
      if (!live) return;
      setRows(value);
      setFirst(value[0]?.id || "");
      setSecond(value.find((job) => job.id !== value[0]?.id)?.id || "");
    }).catch((cause) => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [open, rows, folder, jobId]);
  const selected = [rows?.find((row) => row.id === first), rows?.find((row) => row.id === second)];
  const pair = selected[0] && selected[1] && first !== second && selected[0].fresh_context && selected[1].fresh_context && selected[0].request_hash === selected[1].request_hash && selected[0].setup_hash && selected[0].setup_hash === selected[1].setup_hash && selected[0].baseline_hash && selected[0].baseline_hash === selected[1].baseline_hash && selected[0].baseline_skipped === 0 && selected[1].baseline_skipped === 0 && selected[0].status === "done" && selected[1].status === "done" && selected[0].evidence_mode !== selected[1].evidence_mode ? { repeat: selected[0].evidence_mode === "repeat" ? selected[0] : selected[1], compact: selected[0].evidence_mode === "compact" ? selected[0] : selected[1] } : null;
  const measured = pair && pair.repeat.assessment?.result === "pass" && pair.compact.assessment?.result === "pass" && pair.repeat.usage.length && pair.compact.usage.length && totals(pair.repeat.usage).input > 0 ? 100 * (totals(pair.repeat.usage).input - totals(pair.compact.usage).input) / totals(pair.repeat.usage).input : null;
  const rate = async (id: string, result: "unreviewed" | "pass" | "issues") => {
    try {
      await api(`/jobs/${id}/assessment`, { result }, "PUT");
      setRows((previous) => previous?.map((row) => row.id === id ? { ...row, assessment: { result, note: "" } } : row) || null);
      setError("");
    } catch (cause) { setError(String(cause)); }
  };
  return <details className="job-comparison" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{ko ? "이전 작업과 비교" : "Compare with earlier jobs"}</summary>
    {error && <p role="alert">{error}</p>}
    {open && !rows && !error && <p>{ko ? "작업을 불러오는 중…" : "Loading jobs…"}</p>}
    {rows && <>
      <div className="job-comparison-selectors">
        {[first, second].map((id, index) => <label key={index}>{ko ? `${index + 1}번 작업` : `Job ${index + 1}`}<select aria-label={ko ? `${index + 1}번 작업` : `Job ${index + 1}`} value={id} onChange={(event) => index === 0 ? setFirst(event.target.value) : setSecond(event.target.value)}><option value="">—</option>{rows.map((row) => <option key={row.id} value={row.id}>{row.time} · {row.request_excerpt.slice(0, 65)}</option>)}</select></label>)}
      </div>
      {selected[0] && selected[1] ? <>
        {(first === second || selected[0].request_hash !== selected[1].request_hash) && <p className="job-comparison-caution">{ko ? "두 작업의 요청이 같지 않습니다. 토큰 차이를 절감률로 해석하지 마세요." : "The requests differ. Do not treat the token difference as a savings rate."}</p>}
        <small>{ko ? "같은 요청·구성·시작 파일에서 요약/반복 방식을 각각 실행하고 결과를 직접 확인하세요. CLI 모델 버전과 제공자 캐시는 별도로 확인해야 합니다." : "Run compact and repeat from the same request, setup and starting files, then check both outcomes. CLI model version and provider caches need separate checks."}</small>
        {pair && measured != null && <p className="job-comparison-result">{ko ? `전체 입력 토큰 관측 차이: ${measured.toFixed(1)}% (반복 대비 요약)` : `Observed total input-token difference: ${measured.toFixed(1)}% (compact vs repeat)`}<small>{ko ? `변경 대상인 토론 단계: 반복 ${stageInput(pair.repeat.usage, "discussion").toLocaleString()} / 요약 ${stageInput(pair.compact.usage, "discussion").toLocaleString()} 입력 토큰 · 프롬프트 문자 ${stageChars(pair.repeat.usage, "discussion").toLocaleString()} / ${stageChars(pair.compact.usage, "discussion").toLocaleString()}. 다른 단계와 제공자 캐시도 달라질 수 있어 인과적 절감률이 아닙니다.` : `Changed discussion stage: repeat ${stageInput(pair.repeat.usage, "discussion").toLocaleString()} / compact ${stageInput(pair.compact.usage, "discussion").toLocaleString()} input tokens · prompt characters ${stageChars(pair.repeat.usage, "discussion").toLocaleString()} / ${stageChars(pair.compact.usage, "discussion").toLocaleString()}. Other stages and provider caches may vary; this is not causal savings.`}</small></p>}
        {!pair && <p className="job-comparison-caution">{ko ? "A/B 수치를 내려면 양쪽 모두 새 대화, 동일 요청·에이전트 구성·변경 전 파일, 다른 증거 방식과 완료 상태가 필요합니다. 제외된 시작 파일이 있으면 자동 계산하지 않습니다." : "A/B requires fresh context on both jobs, the same request, team and starting files, different evidence modes and completed results. Omitted baseline files prevent automatic calculation."}</p>}
        {pair && measured == null && <p className="job-comparison-caution">{ko ? "두 작업의 직접 확인 결과를 '확인 완료'로 지정하고 제공자 토큰 보고를 확인하면 관측 차이를 표시합니다." : "Mark both manually checked results OK and confirm reported tokens to show the observed difference."}</p>}
        <div className="job-comparison-table" role="table" aria-label={ko ? "작업 비교" : "Job comparison"}>
          <div role="row"><strong role="columnheader">{ko ? "지표" : "Measure"}</strong><strong role="columnheader">1</strong><strong role="columnheader">2</strong></div>
          {[
            [ko ? "상태" : "Status", selected[0].status, selected[1].status],
            [ko ? "증거 방식" : "Evidence mode", selected[0].evidence_mode === "repeat" ? (ko ? "반복" : "Repeat") : (ko ? "요약" : "Compact"), selected[1].evidence_mode === "repeat" ? (ko ? "반복" : "Repeat") : (ko ? "요약" : "Compact")],
            [ko ? "입력 토큰" : "Input tokens", reported(selected[0].usage, "input"), reported(selected[1].usage, "input")],
            [ko ? "출력 토큰" : "Output tokens", reported(selected[0].usage, "output"), reported(selected[1].usage, "output")],
            [ko ? "프롬프트 문자" : "Prompt characters", promptChars(selected[0].usage), promptChars(selected[1].usage)],
            [ko ? "캐시 읽기*" : "Cache read*", reported(selected[0].usage, "cache"), reported(selected[1].usage, "cache")],
            [ko ? "수정 요청" : "Fix requests", selected[0].review_process.review_fix_required, selected[1].review_process.review_fix_required],
            [ko ? "수정 단계" : "Correction stages", selected[0].review_process.correction_passes, selected[1].review_process.correction_passes],
            [ko ? "변경 파일" : "Changed files", selected[0].change_count ?? "—", selected[1].change_count ?? "—"],
          ].map(([label, a, b]) => <div role="row" key={label}><span role="cell">{label}</span><span role="cell">{a}</span><span role="cell">{b}</span></div>)}
          <div role="row"><span role="cell">{ko ? "직접 확인한 결과" : "Manually checked result"}</span>{selected.filter((row): row is ComparisonJob => !!row).map((row) => <span role="cell" key={row.id}><select aria-label={ko ? `${row.id} 결과 평가` : `Assess ${row.id}`} value={row.assessment?.result || "unreviewed"} onChange={(event) => void rate(row.id, event.target.value as "unreviewed" | "pass" | "issues")}><option value="unreviewed">{ko ? "미확인" : "Unchecked"}</option><option value="pass">{ko ? "확인 완료" : "Checked OK"}</option><option value="issues">{ko ? "문제 있음" : "Issues found"}</option></select></span>)}</div>
        </div>
        <details className="job-comparison-stages"><summary>{ko ? "에이전트·단계별 비교" : "Compare by agent and stage"}</summary><div className="job-comparison-table" role="table" aria-label={ko ? "단계별 작업 비교" : "Stage comparison"}><div role="row"><strong role="columnheader">{ko ? "에이전트 · 단계" : "Agent · stage"}</strong><strong role="columnheader">1</strong><strong role="columnheader">2</strong></div>{Array.from(new Set([...selected[0].usage, ...selected[1].usage].map((row) => `${row.agent}:${row.stage}`))).map((key) => <div role="row" key={key}><span role="cell">{key}</span>{selected.filter((row): row is ComparisonJob => !!row).map((job) => { const usage = job.usage.find((row) => `${row.agent}:${row.stage}` === key); return <span role="cell" key={job.id}>{usage ? `${usage.input_tokens.toLocaleString()} / ${usage.output_tokens.toLocaleString()} · ${usage.prompt_chars?.toLocaleString() ?? "—"} ${ko ? "문자" : "chars"}` : "—"}</span>; })}</div>)}</div></details>
        <small>{ko ? "* 제공자가 보고한 캐시 사용량만 표시합니다. 누락은 0이 아닙니다. 검토 횟수와 직접 평가는 정확도의 자동 점수가 아닙니다." : "* Only provider-reported cache usage is available; missing data is not zero. Review counts and manual checks are not an automatic accuracy score."}</small>
      </> : <p>{ko ? "비교할 작업 두 건을 선택하세요." : "Select two jobs to compare."}</p>}
    </>}
  </details>;
}
