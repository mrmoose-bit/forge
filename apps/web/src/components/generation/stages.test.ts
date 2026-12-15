import { describe, expect, it } from "vitest";
import type { GenerationEventView, GenerationSessionView } from "@/lib/generation-types";
import { stageRows } from "./stages";

const base = {
  createdAt: "2026-12-15T10:00:00.000Z",
  reviewBlueprint: false,
  error: null,
} as unknown as GenerationSessionView;

const change = (from: string, to: string, at: string): GenerationEventView => ({
  seq: 0,
  type: "state.changed",
  level: "info",
  message: "",
  data: { from, to },
  createdAt: at,
});

describe("stageRows", () => {
  it("marks earlier stages done with measured durations and the current one active", () => {
    const rows = stageRows({ ...base, state: "ARCHITECTING" }, [
      change("QUEUED", "ANALYZING", "2026-12-15T10:00:01.000Z"),
      change("ANALYZING", "ARCHITECTING", "2026-12-15T10:00:04.500Z"),
    ]);
    expect(rows.map((r) => r.status)).toEqual(["done", "done", "active", "pending", "pending", "pending", "pending"]);
    expect(rows[1]).toMatchObject({ state: "ANALYZING", durationMs: 3500 });
    expect(rows[2]!.durationMs).toBeUndefined();
  });

  it("shows where a session failed and leaves later stages unreached", () => {
    const rows = stageRows({ ...base, state: "FAILED", error: { code: "INVALID_MODEL_OUTPUT", message: "x", stage: "PLANNING" } }, []);
    const planning = rows.find((r) => r.state === "PLANNING")!;
    expect(planning.status).toBe("failed");
    expect(rows.find((r) => r.state === "READY")!.status).toBe("pending");
  });

  it("includes the approval stage only when review was requested", () => {
    expect(stageRows({ ...base, state: "QUEUED" }, []).some((r) => r.state === "WAITING_FOR_APPROVAL")).toBe(false);
    expect(stageRows({ ...base, state: "WAITING_FOR_APPROVAL", reviewBlueprint: true }, []).find((r) => r.state === "WAITING_FOR_APPROVAL")!.status).toBe("active");
  });
});
