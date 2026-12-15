import { describe, expect, it } from "vitest";
import {
  GENERATION_SESSION_STATES,
  SESSION_TRANSITIONS,
  TERMINAL_SESSION_STATES,
  canTransition,
  sessionStatus,
} from "./domain";

describe("session state machine", () => {
  it("allows the forward pipeline", () => {
    const path = ["QUEUED", "ANALYZING", "ARCHITECTING", "VALIDATING_BLUEPRINT", "PLANNING", "VALIDATING_PLAN", "READY"] as const;
    for (let i = 1; i < path.length; i++) expect(canTransition(path[i - 1]!, path[i]!)).toBe(true);
  });

  it("rejects skipping validation and leaving terminal states", () => {
    expect(canTransition("ARCHITECTING", "PLANNING")).toBe(false);
    expect(canTransition("PLANNING", "READY")).toBe(false);
    expect(canTransition("QUEUED", "READY")).toBe(false);
    for (const terminal of TERMINAL_SESSION_STATES) {
      for (const to of GENERATION_SESSION_STATES) expect(canTransition(terminal, to)).toBe(false);
    }
  });

  it("can fail or cancel from every non-terminal state", () => {
    for (const from of GENERATION_SESSION_STATES) {
      if (TERMINAL_SESSION_STATES.includes(from)) continue;
      expect(canTransition(from, "FAILED")).toBe(true);
      expect(canTransition(from, "CANCELLED")).toBe(true);
    }
  });

  it("only reaches READY from plan validation", () => {
    const into = GENERATION_SESSION_STATES.filter((from) => SESSION_TRANSITIONS[from].includes("READY"));
    expect(into).toEqual(["VALIDATING_PLAN"]);
  });

  it("derives a coarse status", () => {
    expect(sessionStatus("QUEUED")).toBe("queued");
    expect(sessionStatus("ARCHITECTING")).toBe("running");
    expect(sessionStatus("WAITING_FOR_APPROVAL")).toBe("waiting");
    expect(sessionStatus("READY")).toBe("succeeded");
  });
});
