import { describe, expect, it } from "vitest";
import { advancePreview, previewBody } from "./streamed-answer";

describe("live answer display", () => {
  it("shows the same body as the final answer without a protocol marker", () => {
    expect(previewBody("ANSWER\n## 확인\n\n첫 문장")).toBe("## 확인\n\n첫 문장");
    expect(previewBody("ANS")).toBe("");
    expect(previewBody("일반 답변")).toBe("일반 답변");
    expect(previewBody("ANSWER 실제 내용입니다.ANSWER 다음 내용입니다.상태 확인"))
      .toBe("실제 내용입니다.\n\n다음 내용입니다. 상태 확인");
    expect(previewBody("읽었습니다.ANSWER\r\n이 시험 프로젝트는 공유 대화 검증용입니다."))
      .toBe("읽었습니다.\n\n이 시험 프로젝트는 공유 대화 검증용입니다.");
  });

  it("reveals only observed prefixes and catches up when a snapshot grows", () => {
    const target = "내용 ".repeat(300);
    let shown = "";
    for (let i = 0; i < 300 && shown !== target; i++) {
      const next = advancePreview(shown, target);
      expect(target.startsWith(next)).toBe(true);
      expect(next.length).toBeGreaterThan(shown.length);
      shown = next;
    }
    expect(shown).toBe(target);
    expect(advancePreview("수정 전", "수정 후")).toBe("수정 후");
    expect(advancePreview("", "😀 다음")).not.toBe("\ud83d");
  });
});
