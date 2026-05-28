import { describe, it, expect } from "vitest";
import { computeNextOccurrence } from "../lib/recurrence.js";

describe("computeNextOccurrence", () => {
  it("advances daily/weekly/monthly by one period without a lower bound", () => {
    expect(computeNextOccurrence("2026-01-10T10:00:00.000Z", "daily")).toBe(
      "2026-01-11T10:00:00.000Z"
    );
    expect(computeNextOccurrence("2026-01-10T10:00:00.000Z", "weekly")).toBe(
      "2026-01-17T10:00:00.000Z"
    );
    expect(computeNextOccurrence("2026-01-10T10:00:00.000Z", "monthly")).toBe(
      "2026-02-10T10:00:00.000Z"
    );
  });

  it("clamps a monthly step on the 31st to the last day of the shorter month", () => {
    // Jan 31 + 1 month must land on Feb 28 (2026 is not a leap year), not Mar 3.
    expect(computeNextOccurrence("2026-01-31T09:00:00.000Z", "monthly")).toBe(
      "2026-02-28T09:00:00.000Z"
    );
    // Leap year: Jan 31 -> Feb 29.
    expect(computeNextOccurrence("2024-01-31T09:00:00.000Z", "monthly")).toBe(
      "2024-02-29T09:00:00.000Z"
    );
  });

  it("catches an overdue reminder up to strictly after the lower bound", () => {
    const start = "2026-01-01T10:00:00.000Z";
    const now = "2026-01-10T12:00:00.000Z"; // 9+ days overdue for a daily rule
    const next = computeNextOccurrence(start, "daily", now);
    expect(next).not.toBeNull();
    expect(new Date(next!).getTime()).toBeGreaterThan(new Date(now).getTime());
    // First strictly-future daily occurrence after 2026-01-10T12:00 is 2026-01-11T10:00.
    expect(next).toBe("2026-01-11T10:00:00.000Z");
  });

  it("advances exactly one period when not yet overdue", () => {
    const start = "2026-01-10T10:00:00.000Z";
    const now = "2026-01-10T10:30:00.000Z"; // before next daily occurrence
    expect(computeNextOccurrence(start, "daily", now)).toBe(
      "2026-01-11T10:00:00.000Z"
    );
  });

  it("preserves the UTC instant across a US DST spring-forward boundary", () => {
    // 2026 US DST begins 2026-03-08. A daily reminder spanning it must keep the
    // same UTC wall-clock time rather than drifting by an hour.
    expect(computeNextOccurrence("2026-03-07T12:00:00.000Z", "daily")).toBe(
      "2026-03-08T12:00:00.000Z"
    );
    expect(computeNextOccurrence("2026-03-07T12:00:00.000Z", "weekly")).toBe(
      "2026-03-14T12:00:00.000Z"
    );
  });

  it("returns null for an invalid input date", () => {
    expect(computeNextOccurrence("not-a-date", "daily")).toBeNull();
  });
});
