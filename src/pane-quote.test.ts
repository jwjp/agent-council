import { describe, expect, it } from "vitest";
import { compactLegacyQuoteDraft, displayQuotedRequest, quotedRequest, restorePaneDraft, savedPaneDraft } from "./pane-quote";

describe("pane quote", () => {
  it("folds repeated generated quotes without touching a user's own text", () => {
    const prompt = "Claude Code의 다음 답변에 대해 어떻게 생각해? 프로젝트를 확인하고 평가해줘.";
    const generated = `${prompt}\n\n> First point\n> \n> Second point`;
    const compact = compactLegacyQuoteDraft(`${generated}\n\n${generated}`, "project");
    expect(compact?.draft).toBe(prompt);
    expect(compact?.quote.excerpt).toBe("First point\n\nSecond point");
    expect(compactLegacyQuoteDraft(`${generated}\n\nMy own request`, "project")).toBeNull();
  });

  it("adds a selected answer only when sending", () => {
    const quote = { id: 1, folder: "project", source: "Claude Code", excerpt: "A claim to check" };
    expect(quotedRequest("Check this", quote)).toContain("<quoted_answer source=\"Claude Code\">\nA claim to check");
    expect(quotedRequest("Check this", null)).toBe("Check this");
    const restored = restorePaneDraft(savedPaneDraft("Check this", quote), "project");
    expect(restored.draft).toBe("Check this");
    expect(restored.quote).toMatchObject({ source: "Claude Code", excerpt: "A claim to check" });
    expect(restorePaneDraft("My normal draft", "project").quote).toBeNull();
    expect(displayQuotedRequest(quotedRequest("Check this", quote))).toEqual({ prompt: "Check this", source: "Claude Code", excerpt: "A claim to check" });
    expect(displayQuotedRequest("A normal user message")).toBeNull();
  });
});
