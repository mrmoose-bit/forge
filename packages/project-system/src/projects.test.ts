import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ForgeError } from "@forge/shared";
import { InMemoryProjectRepository, SupabaseProjectRepository, copyName } from "./index";

const ALICE = "00000000-0000-4000-8000-00000000000a";
const BOB = "00000000-0000-4000-8000-00000000000b";

describe("InMemoryProjectRepository (repository contract)", () => {
  it("creates, lists and retrieves projects for their owner", async () => {
    const repo = new InMemoryProjectRepository();
    const p = await repo.create(ALICE, { name: "  Solar system  " });
    expect(p.name).toBe("Solar system");
    expect(p.description).toBe("");
    expect(p.projectType).toBeNull();
    expect(await repo.list(ALICE)).toHaveLength(1);
    expect(await repo.get(ALICE, p.id)).toEqual(p);
  });

  it("isolates owners: another user cannot read, update, delete or duplicate by id", async () => {
    const repo = new InMemoryProjectRepository();
    const p = await repo.create(ALICE, { name: "Private" });
    expect(await repo.list(BOB)).toEqual([]);
    expect(await repo.get(BOB, p.id)).toBeNull();
    await expect(repo.update(BOB, p.id, { name: "hijack" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(repo.delete(BOB, p.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(repo.duplicate(BOB, p.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await repo.get(ALICE, p.id))?.name).toBe("Private");
  });

  it("validates input", async () => {
    const repo = new InMemoryProjectRepository();
    await expect(repo.create(ALICE, { name: "" })).rejects.toThrow();
    await expect(repo.create(ALICE, { name: "x".repeat(121) })).rejects.toThrow();
    const p = await repo.create(ALICE, { name: "ok" });
    await expect(repo.update(ALICE, p.id, {})).rejects.toThrow();
  });

  it("orders by most recently updated and supports rename", async () => {
    let t = 0;
    const repo = new InMemoryProjectRepository({ clock: () => new Date(Date.UTC(2026, 0, 1, 0, 0, t++)) });
    const a = await repo.create(ALICE, { name: "a" });
    await repo.create(ALICE, { name: "b" });
    await repo.update(ALICE, a.id, { name: "a2" });
    expect((await repo.list(ALICE)).map((p) => p.name)).toEqual(["a2", "b"]);
  });

  it("duplicates and deletes", async () => {
    const repo = new InMemoryProjectRepository();
    const p = await repo.create(ALICE, { name: "orig", description: "d", projectType: "web" });
    const copy = await repo.duplicate(ALICE, p.id);
    expect(copy).toMatchObject({ name: "orig (copy)", description: "d", projectType: "web" });
    expect(copy.id).not.toBe(p.id);
    await repo.delete(ALICE, p.id);
    expect(await repo.get(ALICE, p.id)).toBeNull();
  });

  it("treats malformed ids as not found", async () => {
    const repo = new InMemoryProjectRepository();
    expect(await repo.get(ALICE, "../../etc")).toBeNull();
  });

  it("keeps copied names within the length limit", () => {
    expect(copyName("x".repeat(120))).toHaveLength(120);
  });
});

/** Records the filters applied by SupabaseProjectRepository without a database. */
function fakeClient(result: { data: unknown; error: unknown }) {
  const calls: Array<[string, ...unknown[]]> = [];
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "insert", "update", "delete", "eq", "order", "limit"]) {
    builder[method] = (...args: unknown[]) => {
      calls.push([method, ...args]);
      return builder;
    };
  }
  builder.maybeSingle = async () => result;
  builder.single = async () => result;
  builder.then = (resolve: (v: unknown) => unknown) => resolve(result);
  const client = { from: (table: string) => (calls.push(["from", table]), builder) } as unknown as SupabaseClient;
  return { client, calls };
}

describe("SupabaseProjectRepository", () => {
  const id = "10000000-0000-4000-8000-000000000001";

  it("always filters by owner_id in addition to RLS", async () => {
    for (const run of [
      (r: SupabaseProjectRepository) => r.list(ALICE),
      (r: SupabaseProjectRepository) => r.get(ALICE, id),
      (r: SupabaseProjectRepository) => r.update(ALICE, id, { name: "n" }).catch(() => undefined),
      (r: SupabaseProjectRepository) => r.delete(ALICE, id).catch(() => undefined),
    ]) {
      const { client, calls } = fakeClient({ data: null, error: null });
      await run(new SupabaseProjectRepository(client));
      expect(calls).toContainEqual(["eq", "owner_id", ALICE]);
    }
  });

  it("reports NOT_FOUND when an update or delete matches no row", async () => {
    const repo = new SupabaseProjectRepository(fakeClient({ data: null, error: null }).client);
    await expect(repo.update(ALICE, id, { name: "n" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const repo2 = new SupabaseProjectRepository(fakeClient({ data: [], error: null }).client);
    await expect(repo2.delete(ALICE, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("does not leak database error messages", async () => {
    const repo = new SupabaseProjectRepository(fakeClient({ data: null, error: { message: "relation secret_table" } }).client);
    const err = await repo.list(ALICE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForgeError);
    expect((err as ForgeError).message).not.toContain("secret_table");
  });

  it("maps rows to domain objects", async () => {
    const row = {
      id,
      owner_id: ALICE,
      name: "n",
      description: "",
      project_type: "web",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const repo = new SupabaseProjectRepository(fakeClient({ data: row, error: null }).client);
    expect(await repo.get(ALICE, id)).toEqual({
      id,
      ownerId: ALICE,
      name: "n",
      description: "",
      projectType: "web",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  });
});
