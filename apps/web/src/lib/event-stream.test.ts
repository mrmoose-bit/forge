import { describe, expect, it } from "vitest";
import type { GenerationEventView, GenerationSessionView } from "./generation-types";
import { createEventStream, parseAfter, sseFrame } from "./event-stream";

const session = (state: GenerationSessionView["state"], lastEventSeq: number) => ({ state, lastEventSeq }) as GenerationSessionView;
const event = (seq: number): GenerationEventView => ({ seq, type: "state.changed", level: "info", message: `e${seq}`, data: {}, createdAt: "2026-12-15T00:00:00Z" });

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return out;
    out += decoder.decode(value);
  }
}

describe("SSE framing", () => {
  it("formats frames and parses resume positions", () => {
    expect(sseFrame({ id: 3, event: "progress", data: { a: 1 } })).toBe('id: 3\nevent: progress\ndata: {"a":1}\n\n');
    expect(parseAfter("12")).toBe(12);
    expect(parseAfter("-1")).toBe(0);
    expect(parseAfter("abc")).toBe(0);
    expect(parseAfter(null)).toBe(0);
  });
});

describe("createEventStream", () => {
  it("delivers persisted events in order after the resume point and ends on a terminal state", async () => {
    const batches = [[event(3), event(4)], [event(5)], []];
    const sessions = [session("PLANNING", 4), session("PLANNING", 4), session("READY", 5), session("READY", 5)];
    const afters: number[] = [];
    const stream = createEventStream({
      after: 2,
      signal: new AbortController().signal,
      fetchEvents: async (after) => {
        afters.push(after);
        return batches.shift() ?? [];
      },
      fetchSession: async () => sessions.shift() ?? session("READY", 5),
      sleep: async () => undefined,
    });
    const text = await readAll(stream);
    expect(afters).toEqual([2, 4, 5]);
    expect([...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))).toEqual([3, 4, 5]);
    expect(text).toContain("event: end");
    expect(text.indexOf("id: 5")).toBeLessThan(text.indexOf("event: end"));
  });

  it("closes (for reconnect) after the max duration and on fetch errors", async () => {
    let t = 0;
    const stream = createEventStream({
      after: 0,
      signal: new AbortController().signal,
      fetchEvents: async () => [],
      fetchSession: async () => session("ANALYZING", 2),
      sleep: async () => void (t += 1000),
      now: () => t,
      maxDurationMs: 3000,
    });
    const text = await readAll(stream);
    expect(text).not.toContain("event: end");

    const failing = createEventStream({
      after: 0,
      signal: new AbortController().signal,
      fetchEvents: async () => Promise.reject(new Error("db down")),
      fetchSession: async () => session("ANALYZING", 2),
      sleep: async () => undefined,
    });
    expect(await readAll(failing)).toContain("event: notice");
  });

  it("stops when the client disconnects", async () => {
    const controller = new AbortController();
    let calls = 0;
    const stream = createEventStream({
      after: 0,
      signal: controller.signal,
      fetchEvents: async () => {
        calls += 1;
        if (calls === 2) controller.abort();
        return [];
      },
      fetchSession: async () => session("ANALYZING", 1),
      sleep: async () => undefined,
    });
    await readAll(stream);
    expect(calls).toBe(2);
  });
});
