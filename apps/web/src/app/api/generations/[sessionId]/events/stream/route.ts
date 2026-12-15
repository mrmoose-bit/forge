import type { NextRequest } from "next/server";
import { resolveRequestId } from "@forge/shared";
import { errorResponse, normalizeError } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { createEventStream, parseAfter } from "@/lib/event-stream";
import { GenerationService } from "@/lib/generations";
import { limitUser } from "@/lib/limits";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ sessionId: string }> };

/**
 * Live progress over server-sent events. Authentication, rate limiting and
 * ownership are checked before the stream opens; errors at that point use
 * the normal JSON envelope.
 */
export async function GET(req: NextRequest, ctx: Ctx): Promise<Response> {
  const requestId = resolveRequestId(req.headers.get("x-request-id"));
  try {
    const user = await requireUser();
    await limitUser("sessionAction");
    const { sessionId } = await ctx.params;
    const service = await GenerationService.forUser(user);
    const session = await service.get(sessionId);
    const after = parseAfter(req.headers.get("last-event-id") ?? req.nextUrl.searchParams.get("after"));
    const stream = createEventStream({
      after,
      signal: req.signal,
      fetchEvents: (from) => service.eventsAfter(session.id, from),
      fetchSession: () => service.get(session.id),
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        "x-request-id": requestId,
      },
    });
  } catch (raw) {
    const error = normalizeError(raw);
    logger().child({ requestId, path: req.nextUrl.pathname }).warn("request.failed", { code: error.code, cause: error.cause });
    return errorResponse(error, requestId);
  }
}
