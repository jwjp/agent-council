import { agentName, type JobQuality, type JobUsage } from "./types";

export function JobTokens({ rows, quality, labels, ko }: { rows: JobUsage[]; quality?: JobQuality | null; labels?: Record<string, string>; ko: boolean }) {
  if (!rows.length && !quality) return null;
  const total = rows.reduce((value, row) => ({ input: value.input + row.input_tokens, output: value.output + row.output_tokens }), { input: 0, output: 0 });
  const cacheRead = rows.reduce((value, row) => value + (row.cache_read_input_tokens || 0), 0);
  const cacheCreated = rows.reduce((value, row) => value + (row.cache_creation_input_tokens || 0), 0);
  const hasCache = rows.some((row) => row.cache_read_input_tokens != null || row.cache_creation_input_tokens != null);
  const stages: Record<string, string> = { plan: "계획", integration: "통합·확인", ...Object.fromEntries(Array.from({length:6}, (_,i)=>[`delegate:${i+1}`,`위임 ${i+1}`])), work: "작업", review: "검토", refinement: "수정", verification: "재검토", discussion: "토론", report: "보고" };
  return <details className="job-tokens">
    <summary>{ko ? "작업별 토큰·검토 지표" : "Job tokens and review metrics"} · {total.input.toLocaleString()} {ko ? "입력" : "in"} / {total.output.toLocaleString()} {ko ? "출력" : "out"}</summary>
    <div>{rows.map((row) => <div key={`${row.agent}:${row.stage}`}><span>{agentName(row.agent, labels)} · {ko ? stages[row.stage] || row.stage : row.stage}</span><span>{row.input_tokens.toLocaleString()} / {row.output_tokens.toLocaleString()}{row.prompt_chars != null && <small> · {row.prompt_chars.toLocaleString()} {ko ? "프롬프트 문자" : "prompt chars"}</small>}{row.uncached_input_tokens != null && <small> · {row.uncached_input_tokens.toLocaleString()} {ko ? "새 입력" : "uncached in"}</small>}{row.cache_read_input_tokens != null && <small> · {row.cache_read_input_tokens.toLocaleString()} {ko ? "캐시 읽기" : "cache read"}</small>}{row.cache_creation_input_tokens != null && <small> · {row.cache_creation_input_tokens.toLocaleString()} {ko ? "캐시 생성" : "cache creation"}</small>}</span></div>)}</div>
    {hasCache && <small>{ko ? `보고된 캐시 읽기 ${cacheRead.toLocaleString()} · 캐시 생성 ${cacheCreated.toLocaleString()}` : `Reported cache read ${cacheRead.toLocaleString()} · cache creation ${cacheCreated.toLocaleString()}`}</small>}
    {quality && <small>{ko ? `검토 통과 ${quality.review_pass} · 수정 요청 ${quality.review_fix_required} · 수정 단계 ${quality.correction_passes} · 실패 호출 ${quality.failed_calls}` : `Review passes ${quality.review_pass} · fixes requested ${quality.review_fix_required} · correction stages ${quality.correction_passes} · failed calls ${quality.failed_calls}`}</small>}
    <small>{ko ? "CLI가 보고한 토큰만 집계합니다. 프롬프트 문자는 전송량의 대략적인 비교 지표입니다. 검토 지표는 결과물의 정확도를 보증하지 않습니다." : "Tokens include only CLI-reported usage. Prompt characters are a rough transfer-size proxy. Review metrics do not guarantee accuracy."}</small>
  </details>;
}
