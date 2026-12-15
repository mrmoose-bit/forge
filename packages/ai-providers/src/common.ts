import { ForgeError } from "@forge/shared";
import type { ChatMessage, FinishReason, Usage } from "@forge/ai-core";

export function requireMessages(messages: ChatMessage[]): void {
  if (!messages.some((m) => m.role !== "system")) {
    throw new ForgeError("BAD_REQUEST", "At least one user or assistant message is required.", { retryable: false });
  }
}

export function systemText(messages: ChatMessage[]): string | undefined {
  const parts = messages.filter((m) => m.role === "system").map((m) => m.content);
  return parts.length ? parts.join("\n\n") : undefined;
}

export function usage(input?: number | null, output?: number | null, total?: number | null): Usage | undefined {
  const out: Usage = {};
  if (typeof input === "number") out.inputTokens = input;
  if (typeof output === "number") out.outputTokens = output;
  if (typeof total === "number") out.totalTokens = total;
  else if (typeof input === "number" && typeof output === "number") out.totalTokens = input + output;
  return Object.keys(out).length ? out : undefined;
}

export function finishReason(value: string | null | undefined, map: Record<string, FinishReason>): FinishReason {
  return (value && map[value]) || (value ? "other" : "stop");
}

export function elapsed(started: number): number {
  return Math.round(performance.now() - started);
}
