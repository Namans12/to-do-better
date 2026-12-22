/** Changes made offline: kept in order, sent later, and checked for conflicts. */
import type { ConnectionKind } from "../types";
import { isBrowserOnline } from "./config";
import { deletePendingOperation, writePendingOperation } from "./idb";
import type { PendingOperation } from "./idb";
import type { TodoChanges } from "./recurrence";
import { supabase } from "./supabase";
import { isAuthError, isNetworkError } from "./syncErrors";
import { type GroupRow, type TodoRow, nowIso } from "./rows";
import { type SnapshotDraft, appendLocalActivity } from "./snapshotModel";
import {
  type VersionedTable,
  activeSession,
  adoptServerVersions,
  assertLoginValid,
  discardRunningRefresh,
  isLoginValid,
  isNewerThan,
  mutateSnapshot,
  operationKeys,
  readOwnPendingOperations,
  refreshRemoteSnapshot,
  sessionEpoch,
} from "./snapshotStore";
import {
  addConnectionItemRemote,
  createConnectionRemote,
  createGroupRemote,
  createTodoRemote,
  cutConnectionRemote,
  deleteConnectionRemote,
  deleteTodoRemote,
  fetchTodoRow,
  mergeConnectionsRemote,
  remoteGroupDelete,
  removeConnectionItemRemote,
  reorderConnectionItemsRemote,
  reorderRemote,
  setTodoCompletionRemote,
  updateConnectionRemote,
  updateGroupRemote,
  updateTodoRemote,
} from "./remoteChanges";

let activeFlush: { epoch: number; promise: Promise<boolean> } | null = null;
let flushRequested = false;

/**
 * Replays a queued edit unless another device changed the row after the version
 * it was based on. `isApplied` recognises our own write whose response was lost.
 */
async function replayEdit(
  table: VersionedTable,
  operation: PendingOperation,
  isApplied: (row: Record<string, unknown>) => boolean,
  apply: () => Promise<string | undefined | void>
) {
  if (!supabase) return;
  const id = operation.payload.id as string;
  const baseUpdatedAt = operation.payload.baseUpdatedAt as string | undefined;
  if (baseUpdatedAt) {
    const { data, error } = await supabase.from(table).select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    const row = data as Record<string, unknown> | null;
    const remoteUpdatedAt = row?.updated_at as string | undefined;
    if (!row || (remoteUpdatedAt && isNewerThan(remoteUpdatedAt, baseUpdatedAt))) {
      if (row && isApplied(row)) {
        await adoptServerVersions(table, new Map([[id, { version: remoteUpdatedAt! }]]));
        return;
      }
      if (!row) await assertLoginValid();
      await mutateSnapshot((snapshot) => {
        if (row && row.user_id === snapshot.userId) showServerRow(snapshot, table, row);
        appendLocalActivity(snapshot, {
          entityType: "sync",
          entityId: id,
          action: "conflict_skipped",
          summary: row
            ? `Skipped an offline ${table.slice(0, -1)} change because a newer remote version already exists.`
            : `Skipped an offline ${table.slice(0, -1)} change because it was deleted on another device.`,
          payload: { table, id, baseUpdatedAt, remoteUpdatedAt, skipped: operation.payload },
        });
      });
      return;
    }
  }
  const version = await apply();
  if (version) await adoptServerVersions(table, new Map([[id, { version }]]));
}

function showServerRow(snapshot: SnapshotDraft, table: VersionedTable, row: Record<string, unknown>) {
  if (table === "todos") {
    const { user_id: _userId, ...todo } = row as unknown as TodoRow;
    snapshot.todos = snapshot.todos.map((item) => (item.id === todo.id ? todo : item));
    return;
  }
  const { user_id: _userId, deleted_at: deletedAt, ...group } = row as unknown as GroupRow;
  snapshot.groups = snapshot.groups.filter((item) => item.id !== group.id);
  if (!deletedAt) snapshot.groups = [...snapshot.groups, group].sort((a, b) => a.position - b.position);
}

function rowMatches(row: Record<string, unknown>, changes: Record<string, unknown>) {
  return Object.entries(changes).every(([key, value]) => {
    if (key === "completed_at" || key === "updated_at") return true;
    const current = row[key] ?? null;
    const expected = value ?? null;
    if (key.endsWith("_at") && typeof current === "string" && typeof expected === "string") {
      return Date.parse(current) === Date.parse(expected);
    }
    return current === expected;
  });
}

export async function withOfflineFallback<T>(
  operation: () => Promise<T>,
  fallback: () => Promise<T>
) {
  if (!isBrowserOnline()) {
    return fallback();
  }
  if ((await readOwnPendingOperations()).length > 0) {
    // Earlier changes are still waiting. Going straight to the server would
    // overtake them (e.g. editing a task that has not been created there yet).
    const result = await fallback();
    void flushPendingOperations();
    return result;
  }
  if (activeSession && !(await isLoginValid())) {
    // Kept for when the login works again; the server would ignore it now.
    return fallback();
  }
  try {
    return await operation();
  } catch (error) {
    if (isNetworkError(error)) {
      return fallback();
    }
    throw error;
  }
}

async function applyQueuedOperation(operation: PendingOperation) {
  const { payload } = operation;
  const id = payload.id as string;
  switch (operation.kind) {
    case "group.create": {
      const group = await createGroupRemote(payload.name as string, id, true);
      await adoptServerVersions("groups", new Map([[id, { version: group.updated_at }]]));
      return;
    }
    case "group.update": {
      const name = payload.name as string;
      await replayEdit("groups", operation, (row) => row.name === name, () => updateGroupRemote(id, name));
      return;
    }
    case "group.delete":
      await replayEdit("groups", operation, (row) => !!row.deleted_at, () => remoteGroupDelete(id));
      return;
    case "group.reorder":
      await reorderRemote("groups", payload.items as Array<{ id: string; position: number }>);
      return;
    case "todo.create": {
      const todo = await createTodoRemote(
        payload.groupId as string,
        payload.title as string,
        payload.description as string | undefined,
        payload.options as Record<string, unknown> | undefined,
        id,
        true
      );
      await adoptServerVersions("todos", new Map([[id, { version: todo.updated_at }]]));
      return;
    }
    case "todo.update": {
      const data = payload.data as Record<string, unknown>;
      await replayEdit(
        "todos",
        operation,
        (row) => rowMatches(row, data),
        async () => (await updateTodoRemote(id, data)).updated_at
      );
      return;
    }
    case "todo.toggleComplete": {
      const changes = payload.changes as TodoChanges | undefined;
      // Entries queued by older versions only say "toggle", so the target state
      // is the opposite of what the server has.
      const completed = changes
        ? (payload.completed as boolean)
        : (await fetchTodoRow(id))?.is_completed !== 1;
      await replayEdit(
        "todos",
        operation,
        (row) => !!changes && rowMatches(row, changes),
        async () => (await setTodoCompletionRemote(id, completed, changes)).updated_at
      );
      return;
    }
    case "todo.delete":
      await replayEdit("todos", operation, (row) => !!row.deleted_at, () => deleteTodoRemote(id));
      return;
    case "todo.reorder":
      await reorderRemote("todos", payload.items as Array<{ id: string; position: number }>);
      return;
    case "todo.ackReminder":
      await replayEdit(
        "todos",
        operation,
        (row) => row.reminder_at == null,
        async () => (await updateTodoRemote(id, { reminder_at: null })).updated_at
      );
      return;
    case "connection.create":
      await createConnectionRemote(
        operation.payload.todoIds as string[],
        operation.payload.name as string | undefined,
        operation.payload.kind as ConnectionKind | undefined,
        operation.payload.id as string
      );
      return;
    case "connection.update":
      await updateConnectionRemote(id, payload.data as Record<string, unknown>);
      return;
    case "connection.addItem":
      await addConnectionItemRemote(
        operation.payload.connectionId as string,
        operation.payload.todoId as string,
        (operation.payload.parentTodoId as string | null | undefined) ?? null
      );
      return;
    case "connection.merge":
      await mergeConnectionsRemote(operation.payload.fromTodoId as string, operation.payload.toTodoId as string);
      return;
    case "connection.cut":
      await cutConnectionRemote(
        operation.payload.connectionId as string,
        operation.payload.fromTodoId as string,
        operation.payload.toTodoId as string
      );
      return;
    case "connection.reorderItems":
      await reorderConnectionItemsRemote(operation.payload.connectionId as string, operation.payload.todoIds as string[]);
      return;
    case "connection.removeItem":
      await removeConnectionItemRemote(operation.payload.connectionId as string, operation.payload.todoId as string);
      return;
    case "connection.delete":
      await deleteConnectionRemote(operation.payload.id as string);
      return;
  }
}

const MAX_OPERATION_ATTEMPTS = 5;

// Failures in quick succession count once, so a short server outage can't use up
// every attempt.
const ATTEMPT_INTERVAL_MS = 60_000;

function describeSyncError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return "Unknown error";
  }
}

async function recordFailedAttempt(operation: PendingOperation, error: unknown) {
  const sinceLast = Date.now() - (Date.parse(operation.lastAttemptAt ?? "") || 0);
  if (sinceLast < ATTEMPT_INTERVAL_MS) return false;
  const attempts = (operation.attempts ?? 0) + 1;
  if (attempts < MAX_OPERATION_ATTEMPTS) {
    await writePendingOperation({ ...operation, attempts, lastAttemptAt: nowIso() });
    return false;
  }
  // Poison operation: drop it, and leave a local trace of what never synced.
  await deletePendingOperation(operation.id);
  await mutateSnapshot((snapshot) => {
    appendLocalActivity(snapshot, {
      entityType: "sync",
      entityId: operation.id,
      action: "operation_dropped",
      summary: `Dropped a queued ${operation.kind} change after ${attempts} failed sync attempts.`,
      payload: {
        kind: operation.kind,
        attempts,
        error: describeSyncError(error),
        dropped: operation.payload,
      },
    });
  });
  return true;
}

/** Replays queued changes in order. Returns whether the queue changed. */
async function drainQueue(epoch: number, attempted: Set<string>) {
  const blocked = new Set<string>();
  let changed = false;
  while (epoch === sessionEpoch && isBrowserOnline()) {
    // Read again every time: replaying a change updates the ones behind it, and
    // the user may be adding more.
    const operation = (await readOwnPendingOperations()).find((item) => !attempted.has(item.id));
    if (!operation || epoch !== sessionEpoch) break;
    attempted.add(operation.id);
    const { writes, needs } = operationKeys(operation);
    if ([...writes, ...needs].some((key) => blocked.has(key))) {
      for (const key of writes) blocked.add(key);
      continue;
    }
    try {
      await assertLoginValid();
      await applyQueuedOperation(operation);
      // Without a valid login, updates match no rows and still "succeed".
      await assertLoginValid();
      await deletePendingOperation(operation.id);
      changed = true;
    } catch (error) {
      // Not this change's fault, so nothing behind it would get through either.
      if (epoch !== sessionEpoch || isNetworkError(error) || isAuthError(error)) break;
      if (!(await isLoginValid())) break;
      if (await recordFailedAttempt(operation, error)) changed = true;
      // Only changes that build on this one have to wait for it.
      for (const key of writes) blocked.add(key);
    }
  }
  return changed;
}

// Two open tabs share one queue and must not replay it at the same time.
function withQueueLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks ? (locks.request("nodes-sync-queue", task) as Promise<T>) : task();
}

export async function flushQueue(): Promise<boolean> {
  if (!supabase || !activeSession || !isBrowserOnline()) return false;
  const epoch = sessionEpoch;
  if (activeFlush?.epoch === epoch) {
    flushRequested = true;
    return activeFlush.promise;
  }
  const previous = activeFlush?.promise;
  const run = async () => {
    await previous?.catch(() => undefined);
    return withQueueLock(async () => {
      const attempted = new Set<string>();
      let changed = false;
      do {
        flushRequested = false;
        changed = (await drainQueue(epoch, attempted)) || changed;
      } while (flushRequested && epoch === sessionEpoch);
      // A refresh already under way may have read the server before our writes.
      if (changed) discardRunningRefresh();
      return changed;
    });
  };
  const flush = {
    epoch,
    promise: run().finally(() => {
      if (activeFlush === flush) activeFlush = null;
    }),
  };
  activeFlush = flush;
  return flush.promise;
}

export async function flushPendingOperations() {
  try {
    if (await flushQueue()) await refreshRemoteSnapshot();
  } catch (error) {
    // Callers run this in the background; the queue is kept for the next try.
    console.warn("Live sync could not send queued changes yet.", error);
  }
}
