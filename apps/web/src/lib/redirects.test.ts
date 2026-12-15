import { describe, expect, it } from "vitest";
import { safeNextPath } from "./redirects";

describe("safeNextPath", () => {
  it("allows same-origin relative paths", () => {
    expect(safeNextPath("/studio/abc")).toBe("/studio/abc");
  });
  it.each(["//evil.com", "https://evil.com", "/\\evil.com", "evil", "/a\nb", "", null, undefined])(
    "rejects %j",
    (value) => {
      expect(safeNextPath(value)).toBe("/studio");
    },
  );
});
