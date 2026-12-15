import { describe, expect, it } from "vitest";
import { TaskGraphError, TaskGraphState } from "./task-state";

const graph = () =>
  new TaskGraphState([
    { id: "setup", dependsOn: [], maxAttempts: 2 },
    { id: "store", dependsOn: ["setup"], maxAttempts: 2 },
    { id: "ui", dependsOn: ["setup"], maxAttempts: 1 },
    { id: "pages", dependsOn: ["store", "ui"], maxAttempts: 2 },
    { id: "docs", dependsOn: [], maxAttempts: 1 },
  ]);

describe("TaskGraphState", () => {
  it("rejects invalid graphs at construction", () => {
    expect(() => new TaskGraphState([{ id: "a", dependsOn: ["b"], maxAttempts: 1 }])).toThrow(TaskGraphError);
    expect(
      () =>
        new TaskGraphState([
          { id: "a", dependsOn: ["b"], maxAttempts: 1 },
          { id: "b", dependsOn: ["a"], maxAttempts: 1 },
        ]),
    ).toThrow(/Circular dependency/);
  });

  it("schedules only tasks whose dependencies succeeded, exposing parallel work", () => {
    const g = graph();
    expect(g.ready()).toEqual(["setup", "docs"]);
    g.start("setup");
    expect(() => g.start("store")).toThrow(/not ready/);
    g.succeed("setup");
    expect(g.ready()).toEqual(["docs", "store", "ui"]);
    g.start("store");
    g.start("ui");
    g.succeed("store");
    expect(g.ready()).toEqual(["docs"]); // pages still waits for ui
    g.succeed("ui");
    expect(g.ready()).toEqual(["docs", "pages"]);
  });

  it("retries retryable failures up to maxAttempts, recording retry metadata", () => {
    const g = graph();
    g.start("setup");
    expect(g.fail("setup", { code: "TIMEOUT", message: "slow", retryable: true })).toBe("retrying");
    expect(g.get("setup")).toMatchObject({ status: "pending", attempts: 1, lastError: { code: "TIMEOUT" } });
    g.start("setup");
    expect(g.fail("setup", { code: "TIMEOUT", message: "slow", retryable: true })).toBe("failed");
    expect(g.get("setup")).toMatchObject({ status: "failed", attempts: 2 });
  });

  it("fails permanently on non-retryable errors and skips all dependents", () => {
    const g = graph();
    g.start("setup");
    g.succeed("setup");
    g.start("ui");
    expect(g.fail("ui", { code: "INVALID_MODEL_OUTPUT", message: "bad", retryable: true })).toBe("failed"); // maxAttempts 1
    expect(g.get("pages")).toMatchObject({ status: "skipped", skippedBecause: 'Dependency "ui" failed.' });
    expect(g.get("store").status).toBe("pending");
    expect(g.ready()).toEqual(["docs", "store"]);
  });

  it("cancellation prevents any further scheduling", () => {
    const g = graph();
    g.start("setup");
    expect(g.cancel().sort()).toEqual(["docs", "pages", "setup", "store", "ui"]);
    expect(g.ready()).toEqual([]);
    expect(g.isFinished()).toBe(true);
    expect(g.counts()).toMatchObject({ cancelled: 5 });
  });

  it("rejects illegal status changes", () => {
    const g = graph();
    expect(() => g.succeed("setup")).toThrow(/expected running/);
    expect(() => g.get("missing")).toThrow(/Unknown task/);
  });
});
