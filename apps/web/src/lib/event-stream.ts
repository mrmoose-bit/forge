import { isTerminalState } from "@forge/shared";
import type { GenerationEventView, GenerationSessionView } from "./generation-types";

/**
 * Server-sent events backed by persisted rows. The stream polls the
 * database for events after the last delivered sequence number, so it needs
 * no extra infrastructure, works across any number of web instances, and
 * resumes exactly where it left off (`Last-Event-ID`). Transport-free for tests.
 */
export interface EventStreamOptions {
  after: number;
  fetchEvents: (after: number) => Promise<GenerationEventView[]>;
  fetchSession: () => Promise<GenerationSessionView>;
  signal: AbortSignal;
  pollMs?: number;
  heartbeatMs?: number;
  /** Close after this long; the browser reconnects with Last-Event-ID. */
  maxDurationMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

const encoder = new TextEncoder();

export function sseFrame(fields: { id?: number; event?: string; data?: unknown; comment?: string; retry?: number }): string {
  let out = "";
  if (fields.comment !== undefined) out += `: ${fields.comment}\n`;
  if (fields.retry !== undefined) out += `retry: ${fields.retry}\n`;
  if (fields.id !== undefined) out += `id: ${fields.id}\n`;
  if (fields.event !== undefined) out += `event: ${fields.event}\n`;
  if (fields.data !== undefined) out += `data: ${JSON.stringify(fields.data)}\n`;
  return `${out}\n`;
}

export function createEventStream(options: EventStreamOptions): ReadableStream<Uint8Array> {
  const pollMs = options.pollMs ?? 1000;
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const maxDurationMs = options.maxDurationMs ?? 120_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  options.signal.addEventListener("abort", onAbort, { once: true });

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (frame: string) => {
        if (!stop.signal.aborted) controller.enqueue(encoder.encode(frame));
      };
      const started = now();
      let lastBeat = started;
      let after = options.after;
      try {
        send(sseFrame({ retry: 3000 }));
        // Initial snapshot so the client renders the current state immediately.
        let session = await options.fetchSession();
        send(sseFrame({ event: "session", data: session }));
        while (!stop.signal.aborted) {
          const events = await options.fetchEvents(after);
          for (const event of events) {
            send(sseFrame({ id: event.seq, event: "progress", data: event }));
            after = event.seq;
          }
          if (events.length > 0) {
            // New events can change the session (state, blueprint, plan): send a fresh snapshot.
            session = await options.fetchSession();
            send(sseFrame({ event: "session", data: session }));
          }
          if (isTerminalState(session.state) && events.length === 0 && after >= session.lastEventSeq) {
            send(sseFrame({ event: "end", data: { state: session.state } }));
            break;
          }
          if (now() - started >= maxDurationMs) break;
          if (now() - lastBeat >= heartbeatMs) {
            send(sseFrame({ comment: "keep-alive" }));
            lastBeat = now();
          }
          if (events.length < 200) await sleep(pollMs, stop.signal);
        }
      } catch {
        // Database or auth hiccup: close; EventSource reconnects with Last-Event-ID.
        send(sseFrame({ event: "notice", data: { message: "Progress stream interrupted; reconnecting." } }));
      } finally {
        options.signal.removeEventListener("abort", onAbort);
        try {
          controller.close();
        } catch {
          // already closed by the client
        }
      }
    },
    cancel() {
      stop.abort();
    },
  });
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/** Parse a Last-Event-ID / ?after= value into a sequence number. */
export function parseAfter(value: string | null | undefined): number {
  if (!value) return 0;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 2_000_000_000 ? n : 0;
}
