/** Test-only helpers: a scripted fetch that records requests. Not exported from the package. */
export interface RecordedRequest {
  method: string;
  url: string;
  headers: Headers;
  body: unknown;
  signal: AbortSignal | undefined;
}

export type Handler = (req: RecordedRequest) => Response | Promise<Response>;

export function scriptedFetch(...handlers: Handler[]) {
  const requests: RecordedRequest[] = [];
  const queue = [...handlers];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined;
    const raw = init?.body ?? (request ? await request.text() : undefined);
    const text = typeof raw === "string" ? raw : undefined;
    const rec: RecordedRequest = {
      method: init?.method ?? request?.method ?? "GET",
      url: request ? request.url : String(input),
      headers: new Headers(init?.headers ?? request?.headers),
      body: text ? JSON.parse(text) : undefined,
      signal: init?.signal ?? request?.signal ?? undefined,
    };
    requests.push(rec);
    if (rec.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
    const handler = queue.length > 1 ? queue.shift()! : queue[0];
    if (!handler) throw new Error("scriptedFetch: no handler");
    return handler(rec);
  }) as typeof fetch;
  return { fetch: fetchImpl, requests };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** Server-sent events body ("data: <json>\n\n" per event). */
export function sse(events: Array<unknown | "[DONE]">): Response {
  const text = events.map((e) => `data: ${e === "[DONE]" ? e : JSON.stringify(e)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export function ndjsonResponse(lines: unknown[]): Response {
  return new Response(lines.map((l) => JSON.stringify(l)).join("\n") + "\n", {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
  });
}

/** A body that emits the given lines, then errors (simulates a dropped connection). */
export function brokenStream(prefix: string): Response {
  const encoder = new TextEncoder();
  let sent = false;
  // error() discards queued chunks, so deliver the prefix first and fail on the next pull.
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(encoder.encode(prefix));
      } else {
        // What undici (Node fetch) raises when a socket drops mid-body.
        controller.error(Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_SOCKET" } }));
      }
    },
  });
  return new Response(body, { status: 200 });
}

export const connectionRefused: Handler = () => {
  throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
};

export const user = [{ role: "user" as const, content: "hello" }];
