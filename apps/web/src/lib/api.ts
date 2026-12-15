import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { ZodError } from "zod";
import { apiFailure, apiSuccess, ForgeError, resolveRequestId, toForgeError } from "@forge/shared";
import { logger } from "./logger";

type Handler<C> = (req: NextRequest, ctx: C, meta: { requestId: string }) => Promise<unknown>;

/**
 * Wraps a route handler with: request ids, consistent JSON envelopes,
 * error normalization (no internal messages leak), and structured logging.
 */
export function apiRoute<C>(handler: Handler<C>) {
  return async (req: NextRequest, ctx: C): Promise<NextResponse> => {
    const requestId = resolveRequestId(req.headers.get("x-request-id"));
    const started = Date.now();
    const log = logger().child({ requestId, method: req.method, path: req.nextUrl.pathname });
    try {
      const data = await handler(req, ctx, { requestId });
      log.info("request.ok", { durationMs: Date.now() - started });
      return NextResponse.json(apiSuccess(data, requestId), { headers: { "x-request-id": requestId } });
    } catch (raw) {
      const error = normalizeError(raw);
      const level = error.httpStatus >= 500 ? "error" : "warn";
      log[level]("request.failed", { durationMs: Date.now() - started, code: error.code, cause: error.cause });
      return errorResponse(error, requestId);
    }
  };
}

/** JSON error envelope (also used by streaming routes before the stream starts). */
export function errorResponse(error: ForgeError, requestId: string): NextResponse {
  const headers: Record<string, string> = { "x-request-id": requestId };
  if (error.code === "RATE_LIMITED" && error.retryAfterMs !== undefined) {
    headers["retry-after"] = String(Math.max(1, Math.ceil(error.retryAfterMs / 1000)));
  }
  return NextResponse.json(apiFailure(error, requestId), { status: error.httpStatus, headers });
}

/** Normalize anything thrown by a handler into a ForgeError. */
export function normalizeError(raw: unknown): ForgeError {
  return raw instanceof ZodError
    ? new ForgeError("VALIDATION_FAILED", "Request validation failed.", {
        details: { issues: raw.issues.map((i) => ({ path: i.path.join("."), message: i.message })) },
      })
    : toForgeError(raw);
}

export async function readJson(req: NextRequest): Promise<unknown> {
  const type = req.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) {
    throw new ForgeError("BAD_REQUEST", "Expected an application/json request body.");
  }
  try {
    return await req.json();
  } catch {
    throw new ForgeError("BAD_REQUEST", "Malformed JSON body.");
  }
}
