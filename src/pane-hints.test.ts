import { describe, expect, it } from "vitest";
import { nextPrompt } from "./pane-hints";

describe("next pane prompt", () => {
  it("does not repeat a question already sent in the same conversation", () => {
    const first = nextPrompt(true, true);
    expect(first).toBe("방금 답변의 근거와 빠진 부분을 확인해줘");
    const second = nextPrompt(true, true, undefined, [first]);
    expect(second).toBe("이 답변을 바탕으로 가장 중요한 다음 작업을 제안해줘");
    expect(nextPrompt(true, true, undefined, [first, second])).not.toBe(first);
  });

  it("rotates cross-pane questions and stops suggesting exhausted prompts", () => {
    const first = nextPrompt(true, false, "Claude Code");
    expect(nextPrompt(true, false, "Claude Code", [first])).toBe("Compare Claude Code's conclusion with the current files");
    expect(nextPrompt(false, false, undefined, [
      "Explore this project and suggest the next step", "Show me the project structure and key files",
    ])).toBe("");
  });
});
