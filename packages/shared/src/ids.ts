import { z } from "zod";

export const uuidSchema = z.uuid();

export function isUuid(value: unknown): value is string {
  return uuidSchema.safeParse(value).success;
}

/** Request identifiers are random UUIDs; reuse an inbound one only if it is well-formed. */
export function resolveRequestId(inbound: string | null | undefined): string {
  if (inbound && /^[A-Za-z0-9-]{8,64}$/.test(inbound)) return inbound;
  return crypto.randomUUID();
}
