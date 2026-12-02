import { describe, expect, it } from "vitest";
import { insertMention, mentionAt, selectedFiles, removeSelectedFile } from "./project-files";

describe("project file mentions", () => {
  it("finds a mention at the caret without consuming earlier text", () => {
    expect(mentionAt("Fix @src/ma now", 11)).toEqual({ start: 4, query: "src/ma" });
    expect(mentionAt("Fix @my file", 12)).toEqual({ start: 4, query: "my file" });
    expect(mentionAt("email@example.com", 17)).toBeNull();
  });
  it("inserts a stable project-relative file reference", () => {
    expect(insertMention("Fix @src/ma now", 4, 11, "src/main.rs")).toEqual({
      text: "Fix @{src/main.rs} now",
      caret: 18,
    });
  });
  it("keeps one removable chip per selected path", () => {
    expect(selectedFiles("Fix @{src/a.rs} and @{src/a.rs} with @{src/b.rs}")).toEqual(["src/a.rs", "src/b.rs"]);
    expect(removeSelectedFile("Fix @{src/a.rs} and @{src/a.rs} with @{src/b.rs}", "src/a.rs")).toBe("Fix and with @{src/b.rs}");
  });
});
