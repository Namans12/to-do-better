export const RECURRENCE_RULES = ["daily", "weekly", "monthly"] as const;

export type RecurrenceRule = (typeof RECURRENCE_RULES)[number];

export function normalizeRecurrenceRule(value: unknown): RecurrenceRule | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (RECURRENCE_RULES.includes(normalized as RecurrenceRule)) {
    return normalized as RecurrenceRule;
  }
  return undefined;
}

// Advance one period using UTC math so reminders don't drift across DST
// boundaries, and clamp monthly steps to the last valid day of the target
// month (e.g. Jan 31 + 1 month → Feb 28/29, not Mar 2/3).
function advanceOnePeriod(date: Date, rule: RecurrenceRule): Date {
  const next = new Date(date.getTime());
  if (rule === "daily") {
    next.setUTCDate(next.getUTCDate() + 1);
  } else if (rule === "weekly") {
    next.setUTCDate(next.getUTCDate() + 7);
  } else {
    const day = next.getUTCDate();
    next.setUTCDate(1);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const lastDayOfMonth = new Date(
      Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)
    ).getUTCDate();
    next.setUTCDate(Math.min(day, lastDayOfMonth));
  }
  return next;
}

export function computeNextOccurrence(
  currentIso: string,
  rule: RecurrenceRule,
  notBeforeIso?: string
): string | null {
  const current = new Date(currentIso);
  if (Number.isNaN(current.getTime())) {
    return null;
  }

  let next = advanceOnePeriod(current, rule);

  // When a reminder is overdue, advance repeatedly until it lands strictly in
  // the future instead of leaving it in the past where it would re-fire.
  if (notBeforeIso) {
    const bound = new Date(notBeforeIso);
    if (!Number.isNaN(bound.getTime())) {
      let guard = 0;
      while (next.getTime() <= bound.getTime() && guard < 10_000) {
        next = advanceOnePeriod(next, rule);
        guard += 1;
      }
    }
  }

  return next.toISOString();
}

export function buildRecurrenceState(
  occurrenceAt: string | null | undefined,
  recurrenceRule: RecurrenceRule | null | undefined
) {
  if (!occurrenceAt || !recurrenceRule) {
    return {
      recurrence_rule: null,
      recurrence_enabled: 0,
      next_occurrence_at: null,
    };
  }

  return {
    recurrence_rule: recurrenceRule,
    recurrence_enabled: 1,
    next_occurrence_at: occurrenceAt,
  };
}
