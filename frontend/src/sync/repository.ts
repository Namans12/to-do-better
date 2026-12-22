/**
 * What the rest of the app uses for live sync. It is built on, lowest first:
 * syncErrors, rows, snapshotModel, snapshotStore, remoteChanges, pendingQueue,
 * realtime and connectionsApi. Each only uses the ones before it.
 */
import type { Session } from "@supabase/supabase-js";
import type { ConnectionKind, Group, Todo, TrashGroup, TrashItem } from "../types";
import { isBrowserOnline } from "./config";
import { readPendingOperations, readSyncSnapshot, writePendingOperation, writeSyncSnapshot } from "./idb";
import type { SyncCacheSnapshot } from "./idb";
import { completionChanges, reminderAckChanges } from "./recurrence";
import { supabase } from "./supabase";
import { isMissingColumnOrRelationError, isNetworkError, toRepositoryError } from "./syncErrors";
import { chunk, nowIso } from "./rows";
import {
  appendLocalActivity,
  assertNoDuplicateTodoTitle,
  assertNotBlocked,
  buildConnectionsFromSnapshotDraft,
  emptySnapshot,
  isInConnection,
  normalizeTodoTitleForStore,
  removeGroupLocally,
  replaceTodoLocally,
  requireGroup,
  requireGroupName,
  requireTodo,
  withPositions,
} from "./snapshotModel";
import {
  type VersionedTable,
  activateSession,
  activeSession,
  commitSnapshot,
  fetchRemoteSnapshot,
  getSnapshot,
  isLoginValid,
  maybeRefreshRemote,
  mutateSnapshot,
  operationKeys,
  queueOperation,
  refreshRemoteSnapshot,
  requireUserId,
  sessionEpoch,
} from "./snapshotStore";
import {
  createGroupRemote,
  createTodoRemote,
  deleteTodoRemote,
  fetchTodoRow,
  remoteGroupDelete,
  remoteRemoveTodoFromConnection,
  remoteRemoveTodosFromConnections,
  reorderRemote,
  setTodoCompletionRemote,
  updateGroupRemote,
  updateTodoRemote,
} from "./remoteChanges";
import { flushQueue, withOfflineFallback } from "./pendingQueue";

export { readSyncedSnapshot } from "./snapshotStore";
export { flushPendingOperations } from "./pendingQueue";
export { subscribeToRealtime } from "./realtime";
export { syncedConnectionsApi } from "./connectionsApi";

type SearchFilters = {
  completed?: "all" | "true" | "false";
  groupId?: string;
  highPriority?: "all" | "true" | "false";
  hasReminder?: "all" | "true" | "false";
  connectionKind?: ConnectionKind | "all";
  sort?: "relevance" | "created_oldest" | "created_newest" | "updated_oldest" | "updated_newest";
};

type SearchResult = {
  id: string;
  title: string;
  description: string | null;
  high_priority: number;
  is_completed: number;
  position: number;
  reminder_at: string | null;
  recurrence_rule: Todo["recurrence_rule"];
  connection_kind: ConnectionKind | null;
  group: { id: string; name: string };
  created_at: string;
  updated_at: string;
};

let lastTrashPurge = { epoch: -1, at: 0 };

/**
 * Older versions did not record whose cache and queued changes these are. Claim
 * them only if the server confirms that this account owns what they refer to;
 * otherwise hide the cache and leave the changes queued for their owner.
 */
async function claimUnownedCache() {
  if (!supabase || !activeSession || !isBrowserOnline()) return;
  const epoch = sessionEpoch;
  const userId = activeSession.user.id;
  const stored = await readSyncSnapshot();
  const unownedOperations = (await readPendingOperations()).filter((operation) => !operation.userId);
  const hasUnownedCache = !stored.userId && (stored.groups.length > 0 || stored.todos.length > 0);
  if (!hasUnownedCache && unownedOperations.length === 0) return;

  const ids: Record<VersionedTable, Set<string>> = { groups: new Set(), todos: new Set() };
  if (hasUnownedCache) for (const group of stored.groups) ids.groups.add(group.id);
  for (const operation of unownedOperations) {
    const { writes, needs } = operationKeys(operation);
    for (const key of [...writes, ...needs]) {
      if (key.startsWith("group:")) ids.groups.add(key.slice("group:".length));
      if (key.startsWith("todo:")) ids.todos.add(key.slice("todo:".length));
    }
  }
  let owned = false;
  for (const table of ["groups", "todos"] as const) {
    for (const idChunk of chunk([...ids[table]])) {
      if (owned) break;
      const { data, error } = await supabase
        .from(table)
        .select("id")
        .eq("user_id", userId)
        .in("id", idChunk)
        .limit(1);
      if (error) throw error;
      owned = (data ?? []).length > 0;
    }
  }
  if (epoch !== sessionEpoch) return;
  if (owned) {
    for (const operation of unownedOperations) await writePendingOperation({ ...operation, userId });
    if (hasUnownedCache) await commitSnapshot({ ...stored, userId });
  } else if (hasUnownedCache) {
    await commitSnapshot(emptySnapshot(userId));
  }
}

const TRASH_PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Has the server delete what has been in the trash for 30 days. */
async function purgeExpiredTrash() {
  if (!supabase) return;
  const epoch = sessionEpoch;
  if (lastTrashPurge.epoch === epoch && Date.now() - lastTrashPurge.at < TRASH_PURGE_INTERVAL_MS) return;
  const { error } = await supabase.rpc("purge_expired_trash");
  if (error) {
    // Housekeeping must not hold up syncing. The function is missing until
    // supabase/schema.sql has been run again.
    console.warn("Live sync could not clear out old trash.", error);
    if (isNetworkError(error)) return;
  }
  lastTrashPurge = { epoch, at: Date.now() };
}

export function setSyncSession(session: Session | null) {
  activateSession(session);
}

/**
 * Brings the cache up to date for an account. `null` means the user signed out:
 * their data is removed from this device, except changes that never synced,
 * which stay queued under their account until they sign in again.
 */
export async function primeSyncState(session: Session | null) {
  activateSession(session);
  if (!session) {
    await writeSyncSnapshot(emptySnapshot());
    return;
  }
  if (!isBrowserOnline()) return;
  const epoch = sessionEpoch;
  // Use the cache for now. Once the login is renewed or rejected, the auth
  // listener calls this again.
  if (!(await isLoginValid())) return;
  try {
    await claimUnownedCache();
    // Send first, so that the refresh already includes this device's changes.
    await flushQueue();
    if (epoch === sessionEpoch) await purgeExpiredTrash();
    if (epoch === sessionEpoch) await refreshRemoteSnapshot();
  } catch (error) {
    if (!isNetworkError(error)) throw error;
    console.warn("Live sync is unreachable; using the cached data.", error);
  }
}

function searchLocal(
  snapshot: SyncCacheSnapshot,
  query: string,
  filters?: SearchFilters
) {
  const lowered = query.toLowerCase();
  const groupById = new Map(snapshot.groups.map((group) => [group.id, group]));
  const connectionKindByTodoId = new Map<string, ConnectionKind>();
  for (const connection of snapshot.connections) {
    for (const item of connection.items) {
      connectionKindByTodoId.set(item.todo_id, connection.kind);
    }
  }

  let results = snapshot.todos
    .filter((todo) => !todo.deleted_at)
    .filter((todo) => `${todo.title} ${todo.description ?? ""}`.toLowerCase().includes(lowered))
    .filter((todo) =>
      filters?.completed && filters.completed !== "all"
        ? String(todo.is_completed === 1) === filters.completed
        : true
    )
    .filter((todo) => (filters?.groupId ? todo.group_id === filters.groupId : true))
    .filter((todo) =>
      filters?.highPriority && filters.highPriority !== "all"
        ? String(todo.high_priority === 1) === filters.highPriority
        : true
    )
    .filter((todo) =>
      filters?.hasReminder && filters.hasReminder !== "all"
        ? String(Boolean(todo.reminder_at)) === filters.hasReminder
        : true
    )
    .filter((todo) =>
      filters?.connectionKind && filters.connectionKind !== "all"
        ? connectionKindByTodoId.get(todo.id) === filters.connectionKind
        : true
    );

  const sort = filters?.sort ?? "relevance";
  if (sort === "created_oldest") {
    results = results.sort((a, b) => a.created_at.localeCompare(b.created_at));
  } else if (sort === "created_newest") {
    results = results.sort((a, b) => b.created_at.localeCompare(a.created_at));
  } else if (sort === "updated_oldest") {
    results = results.sort((a, b) => a.updated_at.localeCompare(b.updated_at));
  } else if (sort === "updated_newest") {
    results = results.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  } else {
    results = results.sort((a, b) => {
      const aTitle = a.title.toLowerCase().includes(lowered) ? 1 : 0;
      const bTitle = b.title.toLowerCase().includes(lowered) ? 1 : 0;
      if (aTitle !== bTitle) return bTitle - aTitle;
      return b.updated_at.localeCompare(a.updated_at);
    });
  }

  return results.map<SearchResult>((todo) => ({
    id: todo.id,
    title: todo.title,
    description: todo.description,
    high_priority: todo.high_priority,
    is_completed: todo.is_completed,
    position: todo.position,
    reminder_at: todo.reminder_at,
    recurrence_rule: todo.recurrence_rule,
    connection_kind: connectionKindByTodoId.get(todo.id) ?? null,
    group: {
      id: todo.group_id,
      name: groupById.get(todo.group_id)?.name ?? "Unknown group",
    },
    created_at: todo.created_at,
    updated_at: todo.updated_at,
  }));
}

function buildTrashPayload(snapshot: SyncCacheSnapshot) {
  const activeGroups = new Map(snapshot.groups.map((group) => [group.id, group]));
  const todos = snapshot.todos
    .filter((todo) => !!todo.deleted_at)
    .map<TrashItem>((todo) => {
      const deletedAt = todo.deleted_at ? new Date(todo.deleted_at) : new Date();
      const purgeAt = new Date(deletedAt.getTime() + 30 * 24 * 60 * 60 * 1000);
      const daysUntilPurge = Math.max(
        0,
        Math.ceil((purgeAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000))
      );
      return {
        ...todo,
        group_name: activeGroups.get(todo.group_id)?.name ?? "Deleted group",
        group_deleted: !activeGroups.has(todo.group_id),
        group_deleted_at: null,
        days_until_purge: daysUntilPurge,
      };
    });
  const groups: TrashGroup[] = [];
  return { todos, groups };
}

export const syncedGroupsApi = {
  list: async () => (await maybeRefreshRemote()).groups,
  get: async (id: string) => (await maybeRefreshRemote()).groups.find((group) => group.id === id) ?? null,
  create: async (name: string) => {
    // Shared by both paths: if the server saved the group but its answer got
    // lost, the queued retry recognises it instead of creating a second one.
    const id = crypto.randomUUID();
    return withOfflineFallback(
      async () => {
        const normalizedName = requireGroupName(await getSnapshot(), name);
        const group = await createGroupRemote(normalizedName, id);
        await mutateSnapshot((draft) => {
          draft.groups = [...draft.groups.filter((item) => item.id !== id), group].sort(
            (a, b) => a.position - b.position
          );
        });
        return group;
      },
      async () => {
        const snapshot = await getSnapshot();
        const normalizedName = requireGroupName(snapshot, name);
        const timestamp = nowIso();
        const group: Group = {
          id,
          name: normalizedName,
          position: snapshot.groups.length,
          created_at: timestamp,
          updated_at: timestamp,
        };
        await mutateSnapshot((draft) => {
          draft.groups.push(group);
          appendLocalActivity(draft, {
            entityType: "group",
            entityId: group.id,
            action: "queued_create",
            summary: `Queued creation of group "${normalizedName}" while offline.`,
          });
        });
        await queueOperation({ kind: "group.create", payload: { id, name: normalizedName } });
        return group;
      }
    );
  },
  update: async (id: string, name: string) =>
    withOfflineFallback(
      async () => {
        const snapshot = await getSnapshot();
        const current = requireGroup(snapshot, id);
        const normalizedName = requireGroupName(snapshot, name, id);
        const updatedAt = await updateGroupRemote(id, normalizedName);
        const next = { ...current, name: normalizedName, updated_at: updatedAt };
        await mutateSnapshot((draft) => {
          draft.groups = draft.groups.map((group) => (group.id === id ? next : group));
        });
        return next;
      },
      async () => {
        const snapshot = await getSnapshot();
        const current = requireGroup(snapshot, id);
        const normalizedName = requireGroupName(snapshot, name, id);
        const next = { ...current, name: normalizedName, updated_at: nowIso() };
        await mutateSnapshot((draft) => {
          draft.groups = draft.groups.map((group) => (group.id === id ? next : group));
        });
        await queueOperation(
          { kind: "group.update", payload: { id, name: normalizedName } },
          { table: "groups", updatedAt: current.updated_at }
        );
        return next;
      }
    ),
  delete: async (id: string) =>
    withOfflineFallback(
      async () => {
        await remoteGroupDelete(id);
        await mutateSnapshot((draft) => removeGroupLocally(draft, id));
      },
      async () => {
        const updatedAt = (await getSnapshot()).groups.find((group) => group.id === id)?.updated_at;
        await mutateSnapshot((draft) => removeGroupLocally(draft, id));
        await queueOperation({ kind: "group.delete", payload: { id } }, { table: "groups", updatedAt });
      }
    ),
  reorder: async (items: { id: string; position: number }[]) => {
    const reorderLocally = () =>
      mutateSnapshot((draft) => {
        draft.groups = withPositions(draft.groups, items).sort((a, b) => a.position - b.position);
      });
    return withOfflineFallback(
      async () => {
        await reorderRemote("groups", items);
        await reorderLocally();
      },
      async () => {
        await reorderLocally();
        await queueOperation({ kind: "group.reorder", payload: { items } });
      }
    );
  },
};

/** Validates and normalises an edit the same way online and offline. */
function prepareTodoChanges(snapshot: SyncCacheSnapshot, current: Todo, data: Record<string, unknown>) {
  const changes: Record<string, unknown> = { ...data };
  if ("high_priority" in changes) {
    changes.high_priority = changes.high_priority ? 1 : 0;
  }
  if ("recurrence_rule" in changes) {
    changes.recurrence_enabled = changes.recurrence_rule ? 1 : 0;
  }
  if ("reminder_at" in changes && !("next_occurrence_at" in changes) && current.next_occurrence_at) {
    // The user picked a new schedule, so the dismissed occurrence is obsolete.
    changes.next_occurrence_at = null;
  }
  if ("title" in changes && changes.title !== undefined) {
    if (typeof changes.title !== "string" || !changes.title.trim()) {
      throw new Error("Title must be a non-empty string");
    }
    changes.title = normalizeTodoTitleForStore(changes.title);
    assertNoDuplicateTodoTitle(snapshot.todos, current.group_id, changes.title as string, current.id);
  }
  return changes;
}

export const syncedTodosApi = {
  list: async (groupId: string) => (await maybeRefreshRemote()).todos.filter((todo) => todo.group_id === groupId),
  get: async (id: string) => (await maybeRefreshRemote()).todos.find((todo) => todo.id === id) ?? null,
  create: async (
    groupId: string,
    title: string,
    description?: string,
    options?: Record<string, unknown>
  ) => {
    const id = crypto.randomUUID();
    const requireTitle = (snapshot: SyncCacheSnapshot) => {
      const normalizedTitle = normalizeTodoTitleForStore(title);
      if (!normalizedTitle) {
        throw new Error("Title is required and must be a non-empty string");
      }
      assertNoDuplicateTodoTitle(snapshot.todos, groupId, normalizedTitle);
      return normalizedTitle;
    };
    return withOfflineFallback(
      async () => {
        const normalizedTitle = requireTitle(await getSnapshot());
        const todo = await createTodoRemote(groupId, normalizedTitle, description, options, id);
        await mutateSnapshot((draft) => {
          draft.todos = [...draft.todos.filter((item) => item.id !== id), todo];
        });
        return todo;
      },
      async () => {
        const snapshot = await getSnapshot();
        const normalizedTitle = requireTitle(snapshot);
        const timestamp = nowIso();
        const todo: Todo = {
          id,
          group_id: groupId,
          title: normalizedTitle,
          description: description ?? null,
          high_priority: options?.high_priority ? 1 : 0,
          reminder_at: (options?.reminder_at as string | null | undefined) ?? null,
          recurrence_rule: (options?.recurrence_rule as Todo["recurrence_rule"] | null | undefined) ?? null,
          recurrence_enabled: options?.recurrence_rule ? 1 : 0,
          next_occurrence_at: null,
          is_completed: 0,
          completed_at: null,
          position: snapshot.todos.filter((item) => item.group_id === groupId && !item.deleted_at).length,
          deleted_at: null,
          created_at: timestamp,
          updated_at: timestamp,
        };
        await mutateSnapshot((draft) => {
          draft.todos.push(todo);
          appendLocalActivity(draft, {
            entityType: "todo",
            entityId: todo.id,
            action: "queued_create",
            summary: `Queued creation of "${normalizedTitle}" while offline.`,
          });
        });
        await queueOperation({
          kind: "todo.create",
          payload: { id, groupId, title: normalizedTitle, description, options },
        });
        return todo;
      }
    );
  },
  update: async (id: string, data: Record<string, unknown>) =>
    withOfflineFallback(
      async () => {
        const snapshot = await getSnapshot();
        const changes = prepareTodoChanges(snapshot, requireTodo(snapshot, id), data);
        const next = await updateTodoRemote(id, changes);
        await mutateSnapshot((draft) => replaceTodoLocally(draft, next));
        return next;
      },
      async () => {
        const snapshot = await getSnapshot();
        const current = requireTodo(snapshot, id);
        const changes = prepareTodoChanges(snapshot, current, data);
        const next: Todo = { ...current, ...changes, updated_at: nowIso() };
        await mutateSnapshot((draft) => replaceTodoLocally(draft, next));
        await queueOperation(
          { kind: "todo.update", payload: { id, data: changes } },
          { table: "todos", updatedAt: current.updated_at }
        );
        return next;
      }
    ),
  acknowledgeReminder: async (id: string) =>
    syncedTodosApi.update(id, reminderAckChanges(requireTodo(await getSnapshot(), id))),
  toggleComplete: async (id: string) => {
    // Decided from what the user sees, not from what the server has by then.
    const completed = requireTodo(await getSnapshot(), id).is_completed !== 1;
    return withOfflineFallback(
      async () => {
        const next = await setTodoCompletionRemote(id, completed);
        await mutateSnapshot((draft) => replaceTodoLocally(draft, next));
        return next;
      },
      async () => {
        const snapshot = await getSnapshot();
        const current = requireTodo(snapshot, id);
        if (completed) assertNotBlocked(snapshot, id);
        const changes = completionChanges(current, completed, isInConnection(snapshot, id));
        const next: Todo = { ...current, ...changes, updated_at: nowIso() };
        await mutateSnapshot((draft) => replaceTodoLocally(draft, next));
        await queueOperation(
          { kind: "todo.toggleComplete", payload: { id, completed, changes } },
          { table: "todos", updatedAt: current.updated_at }
        );
        return next;
      }
    );
  },
  delete: async (id: string) => {
    const deleteLocally = () =>
      mutateSnapshot((draft) => {
        const timestamp = nowIso();
        draft.todos = draft.todos.map((todo) =>
          todo.id === id ? { ...todo, deleted_at: timestamp, updated_at: timestamp } : todo
        );
        draft.connections = buildConnectionsFromSnapshotDraft(draft);
      });
    return withOfflineFallback(
      async () => {
        await deleteTodoRemote(id);
        await deleteLocally();
      },
      async () => {
        const updatedAt = (await getSnapshot()).todos.find((todo) => todo.id === id)?.updated_at;
        await deleteLocally();
        await queueOperation({ kind: "todo.delete", payload: { id } }, { table: "todos", updatedAt });
      }
    );
  },
  reorder: async (items: { id: string; position: number }[]) => {
    const reorderLocally = () =>
      mutateSnapshot((draft) => {
        draft.todos = withPositions(draft.todos, items);
      });
    return withOfflineFallback(
      async () => {
        await reorderRemote("todos", items);
        await reorderLocally();
      },
      async () => {
        await reorderLocally();
        await queueOperation({ kind: "todo.reorder", payload: { items } });
      }
    );
  },
};

export const syncedSearchApi = {
  search: async (query: string, filters?: SearchFilters) => searchLocal(await maybeRefreshRemote(), query, filters),
};

export const syncedTrashApi = {
  list: async () => {
    const snapshot = await maybeRefreshRemote();
    if (!supabase) {
      return buildTrashPayload(snapshot);
    }
    const userId = await requireUserId();
    const { data, error } = await supabase
      .from("groups")
      .select("id, name, deleted_at")
      .eq("user_id", userId)
      .not("deleted_at", "is", null)
      .order("deleted_at", { ascending: false });
    if (error) {
      if (isMissingColumnOrRelationError(error)) {
        console.warn("Live sync trash groups are unavailable; using local trash snapshot only.", error);
        return buildTrashPayload(snapshot);
      }
      throw error;
    }

    const deletedGroups = (data ?? []) as TrashGroup[];
    const deletedGroupById = new Map(deletedGroups.map((group) => [group.id, group]));
    const activeGroups = new Map(snapshot.groups.map((group) => [group.id, group]));

    const todos = snapshot.todos
      .filter((todo) => !!todo.deleted_at)
      .map<TrashItem>((todo) => {
        const deletedAt = todo.deleted_at ? new Date(todo.deleted_at) : new Date();
        const purgeAt = new Date(deletedAt.getTime() + 30 * 24 * 60 * 60 * 1000);
        const daysUntilPurge = Math.max(
          0,
          Math.ceil((purgeAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000))
        );
        const deletedGroup = deletedGroupById.get(todo.group_id);
        return {
          ...todo,
          group_name: activeGroups.get(todo.group_id)?.name ?? deletedGroup?.name ?? "Deleted group",
          group_deleted: !!deletedGroup,
          group_deleted_at: deletedGroup?.deleted_at ?? null,
          days_until_purge: daysUntilPurge,
        };
      });

    return { todos, groups: deletedGroups };
  },
  restoreGroup: async (groupId: string) => {
    if (!supabase) throw new Error("Supabase sync is not configured.");
    const sb = supabase;
    const timestamp = nowIso();
    // Capture the cascade timestamp before clearing it: deleting a group stamps
    // the group and the todos it trashed with the same deleted_at. Restore only
    // those todos, so tasks the user trashed independently beforehand stay
    // trashed instead of being resurrected.
    const { data: groupRow, error: groupRowError } = await sb
      .from("groups")
      .select("deleted_at")
      .eq("id", groupId)
      .maybeSingle();
    if (groupRowError) throw groupRowError;
    const cascadeDeletedAt = groupRow?.deleted_at as string | null | undefined;
    const groupRes = await sb
      .from("groups")
      .update({ deleted_at: null, updated_at: timestamp })
      .eq("id", groupId);
    if (groupRes.error) throw groupRes.error;
    const baseTodoUpdate = () =>
      sb
        .from("todos")
        .update({ deleted_at: null, updated_at: timestamp })
        .eq("group_id", groupId);
    const todosRes = cascadeDeletedAt
      ? await baseTodoUpdate().eq("deleted_at", cascadeDeletedAt)
      : await baseTodoUpdate().not("deleted_at", "is", null);
    if (todosRes.error) throw todosRes.error;
    await fetchRemoteSnapshot();
    return { message: "Group restored", restored_count: 0 };
  },
  deleteGroupPermanently: async (groupId: string) => {
    if (!supabase) throw new Error("Supabase sync is not configured.");
    const { data: groupTodos, error: groupTodosError } = await supabase
      .from("todos")
      .select("id")
      .eq("group_id", groupId);
    if (groupTodosError) throw groupTodosError;
    await remoteRemoveTodosFromConnections((groupTodos ?? []).map((todo) => todo.id as string));
    const todosRes = await supabase.from("todos").delete().eq("group_id", groupId);
    if (todosRes.error) throw todosRes.error;
    const groupsRes = await supabase.from("groups").delete().eq("id", groupId);
    if (groupsRes.error) throw groupsRes.error;
    await fetchRemoteSnapshot();
    return { message: "Group deleted", deleted_todo_count: groupTodos?.length ?? 0 };
  },
  restore: async (id: string) => {
    if (!supabase) throw new Error("Supabase sync is not configured.");
    const todo = await fetchTodoRow(id);
    if (!todo) throw new Error("Task not found.");
    // A task can't be shown without its group, so bring that back as well. The
    // group's other tasks stay in the trash.
    const { error: groupError } = await supabase
      .from("groups")
      .update({ deleted_at: null, updated_at: nowIso() })
      .eq("id", todo.group_id)
      .not("deleted_at", "is", null);
    if (groupError) throw groupError;
    const { error } = await supabase
      .from("todos")
      .update({ deleted_at: null, updated_at: nowIso() })
      .eq("id", id);
    if (error) throw toRepositoryError("restore the task", error);
    await fetchRemoteSnapshot();
    return (await getSnapshot()).todos.find((todo) => todo.id === id)!;
  },
  deletePermanently: async (id: string) => {
    if (!supabase) throw new Error("Supabase sync is not configured.");
    await remoteRemoveTodoFromConnection(id);
    const { error } = await supabase.from("todos").delete().eq("id", id);
    if (error) throw error;
    await fetchRemoteSnapshot();
  },
  empty: async () => {
    if (!supabase) throw new Error("Supabase sync is not configured.");
    const snapshot = await getSnapshot();
    const deletedIds = snapshot.todos.filter((todo) => !!todo.deleted_at).map((todo) => todo.id);
    await remoteRemoveTodosFromConnections(deletedIds);
    for (const ids of chunk(deletedIds)) {
      const todosRes = await supabase.from("todos").delete().in("id", ids);
      if (todosRes.error) throw todosRes.error;
    }
    const userId = await requireUserId();
    const groupsRes = await supabase
      .from("groups")
      .delete()
      .eq("user_id", userId)
      .not("deleted_at", "is", null);
    if (groupsRes.error) throw groupsRes.error;
    await fetchRemoteSnapshot();
  },
};

export const syncedActivityApi = {
  list: async (limit = 50) => (await maybeRefreshRemote()).activity.slice(0, limit),
  entityHistory: async (entityType: string, entityId: string, limit = 100) =>
    (await maybeRefreshRemote()).activity
      .filter((entry) => entry.entity_type === entityType && entry.entity_id === entityId)
      .slice(0, limit),
};
