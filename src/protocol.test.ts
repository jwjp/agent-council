import { describe, it, expect } from "vitest";
import { decodeFrame, parseFrames, EventFrameReader, MAX_EVENT_FRAME } from "./api";
import { windows, countdown, summaryWindow, percent } from "./quotas";
import { linkKind } from "./links";
describe("runtime event replay", () => {
  it("retains a partial frame and ignores heartbeat data", () => {
    const p = parseFrames(
      ': ping\n\nid: 12\ndata: {"text":"한글"}\n\nid: 13\ndata: {',
    );
    expect(p.frames).toHaveLength(2);
    expect(p.rest).toBe("id: 13\ndata: {");
  });
  it("skips a malformed frame by its id instead of replaying it", () => {
    expect(decodeFrame("id: 14\ndata: {broken")).toEqual({ id: 14 });
    expect(decodeFrame(": ping")).toEqual({ id: undefined });
    const ok = decodeFrame('id: 15\ndata: {"id":15,"text":"한글"}');
    expect(ok.id).toBe(15);
    expect(ok.event?.text).toBe("한글");
    expect(decodeFrame("data: not json")).toEqual({ id: undefined });
  });
});
describe("bounded event frames", () => {
  const big = (id: number) =>
    `id: ${id}\ndata: ${JSON.stringify({ id, text: "x".repeat(MAX_EVENT_FRAME + 100) })}\n\n`;
  const small = (id: number) => `id: ${id}\ndata: {"id":${id}}\n\n`;
  const feed = (chunks: string[]) => {
    const reader = new EventFrameReader();
    const frames: string[] = [];
    const skipped: number[] = [];
    for (const chunk of chunks) {
      const out = reader.push(chunk);
      frames.push(...out.frames);
      skipped.push(...out.skipped);
    }
    return { ids: frames.map((f) => decodeFrame(f).id), skipped };
  };
  it("skips an oversized frame the same way whole or split", () => {
    const text = small(1) + big(2) + small(3);
    const whole = feed([text]);
    const split = feed(text.match(/[\s\S]{1,65536}/g)!);
    const tiny = feed([text.slice(0, 40), text.slice(40, 900_000), text.slice(900_000)]);
    for (const result of [whole, split, tiny])
      expect(result).toEqual({ ids: [1, 3], skipped: [2] });
  });
  it("finds the frame end across a CRLF chunk boundary while skipping", () => {
    const text = big(5).replace(/\n/g, "\r\n") + small(6);
    const cut = text.indexOf("\r\n\r\n", 20) + 3;
    expect(feed([text.slice(0, cut), text.slice(cut)])).toEqual({ ids: [6], skipped: [5] });
  });
  it("rejects non-finite payload ids", () => {
    expect(decodeFrame('data: {"id":1e400}')).toEqual({ id: undefined });
    expect(decodeFrame('data: {"id":1.5}')).toEqual({ id: undefined });
  });
});
describe("quota semantics", () => {
  it("labels the limiting window and keeps fractional usage visible", () => {
    expect(
      summaryWindow([
        { label: "5 hours", used: 1, reset: null },
        { label: "Weekly", used: 79, reset: null },
      ])?.label,
    ).toBe("Weekly");
    expect(percent(0.4)).toBe("0.4%");
    expect(percent(99.5)).toBe("99.5%");
    expect(percent(0.04)).toBe("<0.1%");
    expect(percent(99.96)).toBe(">99.9%");
  });
  it("converts remaining fraction to used percentage", () => {
    expect(
      windows("agy", [
        { name: "Models", buckets: [{ remaining_fraction: 0.7 }] },
      ])[0].used,
    ).toBeCloseTo(30);
  });
  it("does not invent unsupported quotas", () => {
    expect(windows("grok", {})).toEqual([]);
  });
  it("shows reset rather than one minute after expiry", () => {
    expect(countdown(100, 101)).toBe("now");
  });
});
describe("file navigation", () => {
  it("accepts file references while rejecting executable URL schemes", () => {
    expect(linkKind("C:/project/main.py:8")).toBe("file");
    expect(linkKind("file:///C:/project/main.py#L2")).toBe("file");
    expect(linkKind("src/main.rs")).toBe("file");
    expect(linkKind("https://example.com")).toBe("web");
    expect(linkKind("javascript:alert(1)")).toBe("blocked");
    expect(linkKind("data:text/html,hello")).toBe("blocked");
    expect(linkKind("//server/file")).toBe("blocked");
  });
});
