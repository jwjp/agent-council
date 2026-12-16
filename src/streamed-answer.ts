const markers = ["ANSWER", "IMPLEMENTED", "PLAN", "PASS", "QUESTION"];
const MAX_VISIBLE_PREVIEW = 12000;

export function boundedPreview(body: string): string {
  const end = Math.min(body.length, MAX_VISIBLE_PREVIEW);
  return body.slice(0, end + (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1]) ? 1 : 0));
}

// The host stores a cumulative CLI preview. Keep its protocol marker out of
// the rendered answer, just as the host does for the saved final message.
export function previewBody(raw: string): string {
  const trimmed = raw.trimStart();
  const newline = trimmed.indexOf("\n");
  const first = newline < 0 ? trimmed : trimmed.slice(0, newline).trim().replace(/^\*+|\*+$/g, "");
  if (newline < 0 && markers.some((marker) => marker.startsWith(first) && first.length > 0)) return "";
  const inline = newline < 0 ? markers.find((marker) => first.startsWith(marker + " ")) : undefined;
  const body = newline >= 0 && markers.includes(first) ? trimmed.slice(newline + 1).trimStart() : inline ? trimmed.slice(inline.length + 1) : raw;
  return boundedPreview(body.replace(/([.!?。])(?:ANSWER|IMPLEMENTED|PLAN|PASS|QUESTION)(?:[ \t]*\r?\n+|[ \t]+)/g, "$1\n\n").replace(/([가-힣][.!?。])([가-힣])/gu, "$1 $2"));
}

// Reveal only text that has already arrived. Catch up faster when the provider
// sends a large snapshot, while keeping short additions readable.
export function advancePreview(current: string, target: string): string {
  let prefix = current;
  if (!target.startsWith(current)) {
    let shared = 0;
    while (shared < current.length && shared < target.length && current[shared] === target[shared]) shared++;
    prefix = current.slice(0, shared);
  }
  const remaining = target.length - prefix.length;
  if (remaining <= 0) return prefix;
  const step = remaining > 2400 ? 96 : remaining > 800 ? 32 : remaining > 160 ? 10 : 3;
  let end = Math.min(target.length, prefix.length + step);
  if (end < target.length && /[\uD800-\uDBFF]/.test(target[end - 1])) end++;
  return target.slice(0, end);
}
