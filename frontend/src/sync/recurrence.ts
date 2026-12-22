import type { Todo } from "../types";

type RecurrenceRule = NonNullable<Todo["recurrence_rule"]>;

// Mirrors app/src/lib/recurrence.ts: UTC math so reminders don't drift, and
// monthly steps clamp to the last valid day of the target month.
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
    const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
    next.setUTCDate(Math.min(day, lastDay));
  }
  return next;
}

/** First occurrence after `currentIso` that is also strictly after `now`. */
export function nextOccurrence(currentIso: string, rule: RecurrenceRule, now: Date): string | null {
  const current = new Date(currentIso);
  if (Number.isNaN(current.getTime())) return null;
  let next = advanceOnePeriod(current, rule);
  for (let guard = 0; next.getTime() <= now.getTime() && guard < 10_000; guard += 1) {
    next = advanceOnePeriod(next, rule);
  }
  return next.toISOString();
}

export type TodoChanges = Partial<
  Pick<Todo, "is_completed" | "completed_at" | "reminder_at" | "next_occurrence_at">
>;

const activeRule = (todo: Todo) => (todo.recurrence_enabled === 1 ? todo.recurrence_rule : null);

/**
 * Changes for dismissing a reminder. A recurring task moves on to its next
 * reminder, and `next_occurrence_at` remembers the dismissed one, which is still
 * to be completed. Without it, completing today's task after dismissing its
 * reminder would skip tomorrow's.
 */
export function reminderAckChanges(todo: Todo, now = new Date()): TodoChanges {
  const rule = activeRule(todo);
  const next = rule && todo.reminder_at ? nextOccurrence(todo.reminder_at, rule, now) : null;
  return next ? { reminder_at: next, next_occurrence_at: todo.reminder_at } : { reminder_at: null };
}

/**
 * Changes for completing or reopening a task. The database allows one active
 * task per title in a group, so a recurring task rolls forward to its next date
 * rather than being copied. Inside a connection it completes normally, because
 * later steps wait for it to be done.
 */
export function completionChanges(
  todo: Todo,
  completed: boolean,
  inConnection: boolean,
  now = new Date()
): TodoChanges {
  if (!completed) return { is_completed: 0, completed_at: null };

  const rule = activeRule(todo);
  if (rule && !inConnection) {
    const { reminder_at: reminder, next_occurrence_at: open } = todo;
    const openIsEarlier = !!open && (!reminder || Date.parse(open) < Date.parse(reminder));
    const due = openIsEarlier ? open : reminder ?? now.toISOString();
    const next = nextOccurrence(due, rule, now);
    if (next) {
      return {
        is_completed: 0,
        completed_at: null,
        reminder_at: reminder ? next : null,
        next_occurrence_at: reminder ? null : next,
      };
    }
  }
  return { is_completed: 1, completed_at: now.toISOString() };
}
