import { describe, expect, it } from "vitest";
import { formatLocalTime } from "../src/logging/logger.js";

describe("runtime logging", () => {
  it("formats timestamps with the local clock", () => {
    expect(formatLocalTime(new Date(2026, 7, 19, 21, 36, 31))).toBe("[21:36:31]");
  });
});
