import type { Activity } from "./types";

const internalToolName = /^(?:command_execution|file_change|mcp_tool_call|Bash|Tool)$/i;

export function visibleActivityText(event?: Activity): string {
  const value = event?.text.trim() || "";
  return internalToolName.test(value) ? "" : value;
}

export function activityPhrase(event: Activity | undefined, ko: boolean): string {
  if (!event || event.text.startsWith("Preparing")) return ko ? "돋보기 꺼내는 중" : "Getting the magnifier ready";
  if (event.kind === "tool") return ko ? "단서를 뒤지는 중" : "Following the clues";
  return ko ? "실마리를 잇는 중" : "Connecting the dots";
}

export function nextPrompt(hasAnswer: boolean, ko: boolean, otherAgent?: string, usedRequests: string[] = []): string {
  const candidates = otherAgent && hasAnswer
    ? ko
      ? [`방금 ${otherAgent}가 한 말에 대해 어떻게 생각해?`, `${otherAgent}의 결론을 현재 파일과 대조해줘`, "다른 패널의 결론에서 놓친 점을 찾아줘"]
      : [`What do you think of what ${otherAgent} just said?`, `Compare ${otherAgent}'s conclusion with the current files`, "Find anything the other pane missed"]
    : hasAnswer
      ? ko
        ? ["방금 답변의 근거와 빠진 부분을 확인해줘", "이 답변을 바탕으로 가장 중요한 다음 작업을 제안해줘", "아직 검증되지 않은 가정을 짚어줘", "지금까지의 결론을 짧게 정리해줘"]
        : ["Check the last answer for evidence and gaps", "Suggest the most important next step from this answer", "Point out assumptions that remain unverified", "Briefly summarize what we've concluded"]
      : ko
        ? ["이 프로젝트를 살펴보고 다음 단계를 제안해줘", "현재 폴더의 구조와 핵심 파일을 알려줘"]
        : ["Explore this project and suggest the next step", "Show me the project structure and key files"];
  const normalize = (value: string) => value.trim().replace(/\s+/g, " ").replace(/[.!?。！？]+$/u, "");
  const used = new Set(usedRequests.slice(-12).map(normalize));
  return candidates.find((candidate) => !used.has(normalize(candidate))) || "";
}
