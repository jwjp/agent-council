import { invoke, isTauri } from "@tauri-apps/api/core";
import type { Activity } from "./types";
interface Runtime {
  url: string;
  token: string;
  version: string;
}
let runtime: Runtime;
let connecting: Promise<Runtime> | undefined;

export class RuntimeConnectionError extends Error {}

export function connect() {
  if (connecting) return connecting;
  const bootstrap = isTauri()
    ? invoke<Runtime>("bootstrap")
    : fetch("/__council/runtime").then(async (r) => {
        const v = await r.json();
        if (!r.ok)
          throw Error(
            v.error || "Start the Rust engine to open this workspace.",
          );
        return v;
      });
  connecting = bootstrap
    .then((next) => (runtime = next))
    .finally(() => {
      connecting = undefined;
    });
  return connecting;
}
export async function api<T>(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  { retryOnDisconnect = false } = {},
): Promise<T> {
  const bootstrap = async () => {
    try {
      return await connect();
    } catch (error) {
      if (!retryOnDisconnect) throw error;
      throw new RuntimeConnectionError(
        "Could not connect to the local engine.",
        { cause: error },
      );
    }
  };
  const active = runtime ?? (await bootstrap());
  const send = async (target: Runtime) => {
    try {
      const response = await fetch(target.url + "/v1" + path, {
        method,
        headers: {
          Authorization: "Bearer " + target.token,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      return { response, raw: await response.text() };
    } catch (error) {
      if (!retryOnDisconnect) throw error;
      throw new RuntimeConnectionError(
        "The local engine connection was interrupted.",
        { cause: error },
      );
    }
  };
  const attempt = await send(active).catch((error) => {
    if (!(error instanceof RuntimeConnectionError)) throw error;
    return undefined;
  });
  // Only callers with a replay-safe operation opt in to a second send.
  const { response, raw } =
    !attempt || (retryOnDisconnect && attempt.response.status === 401)
      ? await send(runtime && runtime !== active ? runtime : await bootstrap())
      : attempt;
  if (retryOnDisconnect && response.status === 401) {
    throw new RuntimeConnectionError(
      "The local engine rejected the connection.",
    );
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw Error(raw || `Request failed (${response.status})`);
  }
  if (!response.ok)
    throw Error(data.error || `Request failed (${response.status})`);
  return data as T;
}
export function persistDraft(folder: string, text: string, attachments: { path: string; fingerprint: string }[] = [], thread = "main") {
  if (!runtime || !folder) return Promise.resolve();
  return fetch(runtime.url + "/v1/draft", {
    method: "PUT",
    headers: {
      Authorization: "Bearer " + runtime.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ folder, thread, text, attachments }),
    keepalive: true,
  }).then(async (response) => {
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      throw Error(detail?.error || "Could not save the draft.");
    }
  });
}
export function parseFrames(buffer: string): {
  frames: string[];
  rest: string;
} {
  const chunks = buffer.replace(/\r\n/g, "\n").split("\n\n");
  return { frames: chunks.slice(0, -1), rest: chunks.at(-1) || "" };
}
/** Largest incomplete event frame kept while waiting for its end (same as the companion). */
export const MAX_EVENT_FRAME = 1024 * 1024;
/**
 * Decodes one SSE frame. A frame whose data is not valid JSON still reports its `id`, so
 * the reader can move past it instead of reconnecting to the same broken frame forever.
 */
export function decodeFrame(frame: string): {
  id?: number;
  event?: Activity;
} {
  const lines = frame.split("\n");
  const idLine = lines.filter((l) => l.startsWith("id:")).at(-1);
  const parsedId = idLine ? Number(idLine.slice(3).trim()) : NaN;
  const id = Number.isSafeInteger(parsedId) ? parsedId : undefined;
  const data = lines
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trimStart())
    .join("\n");
  if (!data) return { id };
  try {
    const event = JSON.parse(data) as Activity;
    if (event && Number.isSafeInteger(event.id)) return { id: event.id, event };
  } catch {}
  return { id };
}
/** The `id:` of a frame, read from its first lines only (the runtime writes it first). */
function headerId(frame: string): number | undefined {
  for (const line of frame.slice(0, 256).split("\n")) {
    if (line.startsWith("data:")) break;
    if (line.startsWith("id:")) {
      const id = Number(line.slice(3).trim());
      if (Number.isSafeInteger(id)) return id;
    }
  }
  return undefined;
}
/**
 * Splits an SSE byte stream into frames with bounded memory. A frame larger than
 * `MAX_EVENT_FRAME` is discarded, whether it arrives whole or across many chunks, and
 * its id is reported so the reader moves past it instead of replaying it forever.
 */
export class EventFrameReader {
  private buffer = "";
  private skipping = false;
  push(text: string): { frames: string[]; skipped: number[] } {
    const frames: string[] = [];
    const skipped: number[] = [];
    this.buffer += text;
    for (;;) {
      if (this.skipping) {
        const normalized = this.buffer.replace(/\r\n/g, "\n");
        const end = normalized.indexOf("\n\n");
        if (end < 0) {
          // Keep only enough to recognise a boundary split across chunks.
          this.buffer = normalized.slice(-2);
          break;
        }
        this.buffer = normalized.slice(end + 2);
        this.skipping = false;
      }
      const parsed = parseFrames(this.buffer);
      this.buffer = parsed.rest;
      for (const frame of parsed.frames) {
        if (frame.length <= MAX_EVENT_FRAME) frames.push(frame);
        else {
          const id = headerId(frame);
          if (id !== undefined) skipped.push(id);
        }
      }
      if (this.buffer.length <= MAX_EVENT_FRAME) break;
      const id = headerId(this.buffer);
      if (id !== undefined) skipped.push(id);
      this.buffer = this.buffer.slice(-2);
      this.skipping = true;
    }
    return { frames, skipped };
  }
}
export async function subscribe(
  after: number,
  signal: AbortSignal,
  onEvent: (event: Activity) => void,
  onStatus: (connected: boolean) => void,
) {
  let cursor = after;
  while (!signal.aborted) {
    try {
      if (!runtime) await connect();
      const response = await fetch(`${runtime.url}/v1/events?after=${cursor}`, {
        headers: { Authorization: "Bearer " + runtime.token },
        signal,
      });
      if (!response.ok || !response.body)
        throw Error("Event connection unavailable");
      onStatus(true);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const frames = new EventFrameReader();
      try {
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          const parsed = frames.push(decoder.decode(value, { stream: true }));
          for (const frame of parsed.frames) {
            const { id, event } = decodeFrame(frame);
            if (id === undefined || id <= cursor) continue;
            cursor = id;
            if (event) onEvent(event);
          }
          for (const id of parsed.skipped) {
            if (id <= cursor) continue;
            console.warn(`Skipped runtime event ${id}: larger than ${MAX_EVENT_FRAME} bytes.`);
            cursor = id;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    } catch (error) {
      if (signal.aborted) return;
      onStatus(false);
    }
    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        const id = setTimeout(resolve, 2000);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(id);
            resolve();
          },
          { once: true },
        );
      });
      if (!signal.aborted)
        try {
          await connect();
        } catch {}
    }
  }
}
export const pickFolder = async () =>
  isTauri()
    ? invoke<string | null>("select_folder")
    : window.prompt("Project folder path / 프로젝트 폴더 경로");
export const external = async (url: string) => {
  if (isTauri()) return invoke("open_external", { url });
  if (/^https?:\/\//.test(url))
    window.open(url, "_blank", "noopener,noreferrer");
};
export const desktop = isTauri();
