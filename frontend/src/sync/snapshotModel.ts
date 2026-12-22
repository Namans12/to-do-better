/** What a snapshot looks like and how one is changed. No requests, no storage. */
import type { Connection, ConnectionItem, ConnectionKind, Group, Todo } from "../types";
import { getBranchItemsPreorder } from "../utils/connectionKinds";
import type { SyncCacheSnapshot } from "./idb";
import { type ConnectionItemRow, type ConnectionRow, nowIso } from "./rows";

export type SnapshotDraft = SyncCacheSnapshot;

export const MAX_CONNECTION_ITEMS = 7;
export const MAX_BRANCH_CHILDREN = 2;
export const MAX_BRANCH_DEPTH = 7;

function getBranchRootTodoId(items: Array<{ todo_id: string; parent_todo_id: string | null; position: number }>) {
  return items.find((item) => item.parent_todo_id == null)?.todo_id ?? items[0]?.todo_id ?? null;
}

export function getEffectiveBranchParentTodoId(
  items: Array<{ todo_id: string; parent_todo_id: string | null; position: number }>,
  item: { todo_id: string; parent_todo_id: string | null }
) {
  if (item.parent_todo_id) return item.parent_todo_id;
  const rootTodoId = getBranchRootTodoId(items);
  if (!rootTodoId || rootTodoId === item.todo_id) return null;
  return rootTodoId;
}

function autoCapitalize(str: string): string {
  if (!str.length) return str;
  return str.charAt(0).toUpperCase() + str.slice(1);
}

export function normalizeTodoTitleForStore(title: string): string {
  return autoCapitalize(title.trim());
}

export function normalizeTodoTitleForCompare(title: string): string {
  return title.trim().toLowerCase();
}

export function normalizeGroupNameForStore(name: string): string {
  return autoCapitalize(name.trim());
}

export function normalizeGroupNameForCompare(name: string): string {
  return name.trim().toLowerCase();
}

function assertNoDuplicateGroupName(groups: Group[], name: string, exceptId?: string) {
  const normalized = normalizeGroupNameForCompare(name);
  const duplicate = groups.some(
    (group) => group.id !== exceptId && normalizeGroupNameForCompare(group.name) === normalized
  );
  if (duplicate) {
    throw new Error(
      "A group with this name already exists (including in Trash). Restore or permanently delete it first."
    );
  }
}

export function assertNoDuplicateTodoTitle(
  todos: Todo[],
  groupId: string,
  title: string,
  exceptId?: string
) {
  const normalized = normalizeTodoTitleForCompare(title);
  const duplicate = todos.some(
    (todo) =>
      todo.group_id === groupId &&
      !todo.deleted_at &&
      todo.id !== exceptId &&
      normalizeTodoTitleForCompare(todo.title) === normalized
  );
  if (duplicate) {
    throw new Error("A to-do with this title already exists in this group");
  }
}

export function emptySnapshot(userId?: string): SyncCacheSnapshot {
  return { userId, groups: [], todos: [], connections: [], activity: [], lastSyncedAt: null };
}

export function buildConnectionProgress(kind: ConnectionKind, items: ConnectionItem[]) {
  const total = items.length;
  const completed = items.filter((item) => item.is_completed === 1).length;

  let blockedTitles: string[] = [];
  let availableCount = items.filter((item) => item.is_completed !== 1).length;
  let blockedCount = 0;
  let nextAvailableItemId: string | null = null;
  let nextUnlockTitle: string | null = null;
  let criticalPathLength = 0;

  if (kind === "related") {
    const next = items.find((item) => item.is_completed !== 1) ?? null;
    nextAvailableItemId = next?.todo_id ?? null;
    criticalPathLength = Math.max(0, total - completed);
  } else if (kind === "branch") {
    const ordered = getBranchItemsPreorder({
      id: "branch-progress",
      name: null,
      kind: "branch",
      items,
      progress: {
        total: 0,
        completed: 0,
        percentage: 0,
        blocked_count: 0,
        available_count: 0,
        next_available_item_id: null,
      },
      is_fully_complete: false,
      created_at: "",
    });
    const byTodoId = new Map(items.map((item) => [item.todo_id, item] as const));
    const available = ordered.filter((item) => {
      if (item.is_completed === 1) return false;
      let parentId = item.parent_todo_id;
      while (parentId) {
        const parent = byTodoId.get(parentId);
        if (!parent || parent.is_completed !== 1) return false;
        parentId = parent.parent_todo_id;
      }
      return true;
    });
    const availableIds = new Set(available.map((item) => item.todo_id));
    const blocked = ordered.filter((item) => item.is_completed !== 1 && !availableIds.has(item.todo_id));
    const incompleteIds = new Set(items.filter((item) => item.is_completed !== 1).map((item) => item.todo_id));
    const longestPath = (parentTodoId: string | null): number => {
      let best = 0;
      for (const child of items
        .filter((item) => (item.parent_todo_id ?? (ordered[0]?.todo_id === item.todo_id ? null : ordered[0]?.todo_id ?? null)) === parentTodoId)
        .sort((a, b) => a.position - b.position)) {
        const selfCost = incompleteIds.has(child.todo_id) ? 1 : 0;
        best = Math.max(best, selfCost + longestPath(child.todo_id));
      }
      return best;
    };
    nextAvailableItemId = available[0]?.todo_id ?? null;
    availableCount = available.length;
    blockedTitles = blocked.map((item) => item.title);
    blockedCount = blockedTitles.length;
    nextUnlockTitle = blockedTitles[0] ?? null;
    criticalPathLength = longestPath(null);
  } else {
    const firstIncompleteIndex = items.findIndex((item) => item.is_completed !== 1);
    if (firstIncompleteIndex === -1) {
      availableCount = 0;
      blockedCount = 0;
    } else {
      const next = items[firstIncompleteIndex] ?? null;
      nextAvailableItemId = next?.todo_id ?? null;
      blockedTitles = items
        .slice(firstIncompleteIndex + 1)
        .filter((item) => item.is_completed !== 1)
        .map((item) => item.title);
      blockedCount = blockedTitles.length;
      availableCount = 1;
      nextUnlockTitle = blockedTitles[0] ?? null;
      criticalPathLength = items
        .slice(firstIncompleteIndex)
        .filter((item) => item.is_completed !== 1).length;
    }
  }

  return {
    total,
    completed,
    percentage: total === 0 ? 0 : Math.round((completed / total) * 100),
    blocked_count: blockedCount,
    available_count: availableCount,
    next_available_item_id: nextAvailableItemId,
    blocked_titles: blockedTitles,
    next_unlock_title: nextUnlockTitle,
    critical_path_length: criticalPathLength,
  };
}

export function buildConnections(
  connectionRows: ConnectionRow[],
  itemRows: ConnectionItemRow[],
  todos: Todo[]
): Connection[] {
  const todoById = new Map(todos.map((todo) => [todo.id, todo]));
  const groupedItems = new Map<string, ConnectionItem[]>();

  for (const item of itemRows) {
    const todo = todoById.get(item.todo_id);
    if (!todo || todo.deleted_at) continue;
    const mapped: ConnectionItem = {
      id: item.id,
      todo_id: item.todo_id,
      parent_todo_id: item.parent_todo_id,
      title: todo.title,
      is_completed: todo.is_completed,
      high_priority: todo.high_priority,
      completed_at: todo.completed_at,
      created_at: todo.created_at,
      position: item.position,
    };
    const existing = groupedItems.get(item.connection_id) ?? [];
    existing.push(mapped);
    groupedItems.set(item.connection_id, existing);
  }

  return connectionRows
    .filter((row) => !row.deleted_at)
    .map((row) => {
      const items = (groupedItems.get(row.id) ?? []).sort((a, b) => a.position - b.position);
      const progress = buildConnectionProgress(row.kind, items);
      return {
        id: row.id,
        name: row.name,
        kind: row.kind,
        items,
        progress,
        is_fully_complete: items.length > 0 && items.every((item) => item.is_completed === 1),
        created_at: row.created_at,
      };
    })
    .filter((connection) => connection.items.length >= 2);
}

export function buildConnectionsFromSnapshotDraft(snapshot: SyncCacheSnapshot): Connection[] {
  const todoById = new Map(snapshot.todos.map((todo) => [todo.id, todo] as const));
  return snapshot.connections
    .map((connection) => {
      const items = connection.items
        .slice()
        .sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER))
        .map((item, index) => {
          const todo = todoById.get(item.todo_id);
          if (!todo || todo.deleted_at) return null;
          return {
            ...item,
            parent_todo_id: item.parent_todo_id ?? null,
            title: todo.title,
            is_completed: todo.is_completed,
            high_priority: todo.high_priority,
            completed_at: todo.completed_at,
            created_at: todo.created_at,
            position: index,
          };
        })
        .filter(Boolean) as ConnectionItem[];
      return {
        ...connection,
        items,
        progress: buildConnectionProgress(connection.kind, items),
        is_fully_complete: items.length > 0 && items.every((item) => item.is_completed === 1),
      };
    })
    .filter((connection) => connection.items.length >= 2);
}

export function appendLocalActivity(
  snapshot: SyncCacheSnapshot,
  entry: {
    entityType: string;
    entityId: string;
    action: string;
    summary: string;
    payload?: unknown;
  }
) {
  snapshot.activity = [
    {
      id: crypto.randomUUID(),
      entity_type: entry.entityType,
      entity_id: entry.entityId,
      action: entry.action,
      summary: entry.summary,
      payload_json: entry.payload ? JSON.stringify(entry.payload) : null,
      payload: entry.payload ?? null,
      created_at: nowIso(),
    },
    ...snapshot.activity,
  ].slice(0, 200);
}

export function ensureConnectionSizeAllowed(_kind: ConnectionKind, itemCount: number) {
  if (itemCount > MAX_CONNECTION_ITEMS) {
    throw new Error("Connections can have at most 7 items.");
  }
}

export function assertNotBlocked(snapshot: SyncCacheSnapshot, id: string) {
  const connection = snapshot.connections.find((item) =>
    item.items.some((connectionItem) => connectionItem.todo_id === id)
  );
  if (connection?.kind !== "dependency") return;
  const firstIncomplete = connection.items.find((item) => item.is_completed !== 1);
  if (firstIncomplete && firstIncomplete.todo_id !== id) {
    throw new Error("This dependency task is still blocked by an earlier step.");
  }
}

export function isInConnection(snapshot: SyncCacheSnapshot, id: string) {
  return snapshot.connections.some((connection) => connection.items.some((item) => item.todo_id === id));
}

export function requireGroupName(snapshot: SyncCacheSnapshot, name: string, exceptId?: string) {
  const normalizedName = normalizeGroupNameForStore(name);
  if (!normalizedName) {
    throw new Error("Name is required and must be a non-empty string");
  }
  assertNoDuplicateGroupName(snapshot.groups, normalizedName, exceptId);
  return normalizedName;
}

export function requireGroup(snapshot: SyncCacheSnapshot, id: string) {
  const group = snapshot.groups.find((item) => item.id === id);
  if (!group) throw new Error("Group not found.");
  return group;
}

export function requireTodo(snapshot: SyncCacheSnapshot, id: string) {
  const todo = snapshot.todos.find((item) => item.id === id);
  if (!todo) throw new Error("Task not found.");
  return todo;
}

export function removeGroupLocally(draft: SnapshotDraft, id: string) {
  const timestamp = nowIso();
  draft.groups = draft.groups.filter((group) => group.id !== id);
  draft.todos = draft.todos.map((todo) =>
    todo.group_id === id && !todo.deleted_at
      ? { ...todo, deleted_at: timestamp, updated_at: timestamp }
      : todo
  );
  draft.connections = buildConnectionsFromSnapshotDraft(draft);
}

// updated_at is left alone: it has to stay the server's version of the row for
// later edits to be compared against.
export function withPositions<T extends { id: string; position: number }>(
  rows: T[],
  items: { id: string; position: number }[]
) {
  const positions = new Map(items.map((item) => [item.id, item.position]));
  return rows.map((row) =>
    positions.has(row.id) ? { ...row, position: positions.get(row.id)! } : row
  );
}

export function replaceTodoLocally(draft: SnapshotDraft, next: Todo) {
  draft.todos = draft.todos.map((todo) => (todo.id === next.id ? next : todo));
  draft.connections = buildConnectionsFromSnapshotDraft(draft);
}
