import { z } from "zod";

/**
 * Building blocks for AI-facing schemas. Every list is bounded and every
 * string has a maximum length, so a model cannot produce an unbounded
 * document, and nothing here transforms values (schemas must stay
 * representable as JSON Schema for providers that enforce it natively).
 */
export const ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

/** Stable, human-readable identifier used for cross-references. */
export const refId = z
  .string()
  .regex(ID_PATTERN, "Use a lowercase kebab-case id (letters, digits, hyphens; starts with a letter).");

export const text = (max = 500) => z.string().trim().min(1).max(max);

export const list = <T extends z.ZodType>(item: T, max: number, min = 0) => z.array(item).min(min).max(max);

export interface Issue {
  path: (string | number)[];
  message: string;
}

/** Report duplicate `id`s within one collection. */
export function duplicateIds(items: readonly { id: string }[], path: (string | number)[], what: string): Issue[] {
  const seen = new Map<string, number>();
  const issues: Issue[] = [];
  items.forEach((item, index) => {
    const first = seen.get(item.id);
    if (first !== undefined) {
      issues.push({ path: [...path, index, "id"], message: `Duplicate ${what} id "${item.id}" (also used at index ${first}).` });
    } else {
      seen.set(item.id, index);
    }
  });
  return issues;
}

/** Report references that do not resolve to a known id. */
export function unknownRefs(
  refs: readonly string[],
  known: ReadonlySet<string>,
  path: (string | number)[],
  what: string,
): Issue[] {
  const issues: Issue[] = [];
  refs.forEach((ref, index) => {
    if (!known.has(ref)) issues.push({ path: [...path, index], message: `Unknown ${what} "${ref}".` });
  });
  return issues;
}

export function addIssues(ctx: z.RefinementCtx, issues: readonly Issue[]): void {
  for (const issue of issues) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
}

/** Flatten a Zod error into stable `{ path, message }` pairs. */
export function issuesOf(error: z.ZodError): Issue[] {
  return error.issues.map((i) => ({ path: i.path.map((p) => (typeof p === "symbol" ? String(p) : p)), message: i.message }));
}
