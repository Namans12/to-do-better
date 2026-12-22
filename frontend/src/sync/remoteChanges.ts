/** The changes themselves, as requests to the server. */
import type { Connection, ConnectionKind, Group, Todo } from "../types";
import { completionChanges } from "./recurrence";
import type { TodoChanges } from "./recurrence";
import { supabase } from "./supabase";
import { isMissingColumnOrRelationError, toRepositoryError } from "./syncErrors";
import {
  type ActivityRow,
  type ConnectionItemRow,
  type ConnectionRow,
  type GroupRow,
  type TodoRow,
  chunk,
  fetchConnectionItemsForConnection,
  insertConnectionItemRows,
  nowIso,
} from "./rows";
import {
  MAX_BRANCH_CHILDREN,
  MAX_BRANCH_DEPTH,
  MAX_CONNECTION_ITEMS,
  assertNotBlocked,
  ensureConnectionSizeAllowed,
  getEffectiveBranchParentTodoId,
  isInConnection,
  normalizeGroupNameForCompare,
  normalizeGroupNameForStore,
  normalizeTodoTitleForCompare,
  normalizeTodoTitleForStore,
} from "./snapshotModel";
import {
  type VersionedTable,
  adoptServerVersions,
  fetchRemoteSnapshot,
  getSnapshot,
  maybeRefreshRemote,
  requireUserId,
} from "./snapshotStore";

async function writeRemoteActivity(
  entityType: string,
  entityId: string,
  action: string,
  summary: string,
  payload?: unknown
) {
  if (!supabase) return;
  const userId = await requireUserId();
  const row: ActivityRow = {
    id: crypto.randomUUID(),
    user_id: userId,
    entity_type: entityType,
    entity_id: entityId,
    action,
    summary,
    payload_json: payload ? JSON.stringify(payload) : null,
    created_at: nowIso(),
  };
  const { error } = await supabase.from("activity_logs").insert(row);
  if (error) {
    console.warn("Live sync activity write failed; continuing without blocking the main action.", error);
  }
}

export async function remoteGroupDelete(groupId: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const timestamp = nowIso();
  const { error: groupError } = await supabase
    .from("groups")
    .update({ deleted_at: timestamp, updated_at: timestamp })
    .eq("id", groupId);
  if (groupError) throw groupError;
  const { error: todoError } = await supabase
    .from("todos")
    .update({ deleted_at: timestamp, updated_at: timestamp })
    .eq("group_id", groupId)
    .is("deleted_at", null);
  if (todoError) throw todoError;
}

async function findConnectionRowByTodoId(todoId: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const { data, error } = await supabase
    .from("connection_items")
    .select("connection_id")
    .eq("todo_id", todoId)
    .maybeSingle();
  if (error) throw error;
  return data?.connection_id as string | undefined;
}

async function listConnectionRowIdsByTodoId(todoId: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const { data, error } = await supabase
    .from("connection_items")
    .select("connection_id")
    .eq("todo_id", todoId);
  if (error) throw error;
  return (data ?? []).map((row) => row.connection_id as string);
}

export function buildMergedTodoIds(
  fromIds: string[],
  toIds: string[],
  fromTodoId: string,
  toTodoId: string,
  mergedKind: ConnectionKind
) {
  if (fromIds.length < 1 || toIds.length < 1) {
    throw new Error("Cannot merge empty connections.");
  }

  const orientFrom = () => {
    if (fromIds[fromIds.length - 1] === fromTodoId) return fromIds;
    if (fromIds[0] === fromTodoId) return [...fromIds].reverse();
    return null;
  };

  const orientTo = () => {
    if (toIds[0] === toTodoId) return toIds;
    if (toIds[toIds.length - 1] === toTodoId) return [...toIds].reverse();
    return null;
  };

  const fromChain = orientFrom();
  const toChain = orientTo();
  if (!fromChain || !toChain) {
    throw new Error(
      "Merge requires linking chain endpoints. Select an endpoint task from each connection."
    );
  }

  const overlap = fromChain.some((id) => toChain.includes(id));
  if (overlap) {
    throw new Error("Cannot merge connections that share tasks.");
  }

  const mergedTodoIds = [...fromChain, ...toChain];
  if (mergedTodoIds.length > MAX_CONNECTION_ITEMS) {
    throw new Error("Merged connection exceeds max depth of 7 items.");
  }
  if (mergedKind === "branch") {
    throw new Error("Merging existing branch trees is not supported. Attach new child tasks directly to a branch node.");
  }
  if (new Set(mergedTodoIds).size !== mergedTodoIds.length) {
    throw new Error("Merged chain produced duplicate tasks.");
  }

  return mergedTodoIds;
}

async function remoteCleanupConnection(connectionId: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const items = await fetchConnectionItemsForConnection(connectionId);
  if (items.length >= 2) return;
  await supabase.from("connection_items").delete().eq("connection_id", connectionId);
  await supabase
    .from("connections")
    .update({ deleted_at: nowIso(), updated_at: nowIso() })
    .eq("id", connectionId);
}

export async function remoteRemoveTodoFromConnection(todoId: string) {
  const connectionId = await findConnectionRowByTodoId(todoId);
  if (!connectionId || !supabase) return;
  const { error } = await supabase.from("connection_items").delete().eq("todo_id", todoId);
  if (error) throw error;
  await remoteCleanupConnection(connectionId);
}

export async function remoteRemoveTodosFromConnections(todoIds: string[]) {
  if (!supabase) return;
  const connectionIds = new Set<string>();
  for (const ids of chunk(todoIds)) {
    const { data, error } = await supabase
      .from("connection_items")
      .select("connection_id")
      .in("todo_id", ids);
    if (error) throw error;
    if (!data?.length) continue;
    for (const row of data) connectionIds.add(row.connection_id as string);
    const { error: deleteError } = await supabase.from("connection_items").delete().in("todo_id", ids);
    if (deleteError) throw deleteError;
  }
  for (const connectionId of connectionIds) await remoteCleanupConnection(connectionId);
}

async function remoteBuildConnection(connectionId: string) {
  const snapshot = await fetchRemoteSnapshot();
  const connection = snapshot.connections.find((item) => item.id === connectionId);
  if (!connection) throw new Error("Connection not found.");
  return connection;
}

// Neither create asks first whether the name is taken: the local copy was just
// checked, and the database's unique index has the final say either way.
export async function createGroupRemote(name: string, id: string, isReplay = false) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const userId = await requireUserId();
  const normalizedName = normalizeGroupNameForStore(name);
  if (!normalizedName) {
    throw new Error("Name is required and must be a non-empty string");
  }
  // Idempotent replay: a prior attempt may have inserted this row (by client id)
  // before its queue entry was deleted. Treat that as success instead of failing
  // on the row we ourselves created.
  if (isReplay) {
    const { data: existingById, error: existingError } = await supabase
      .from("groups")
      .select("id,name,position,created_at,updated_at")
      .eq("id", id)
      .maybeSingle();
    if (existingError) throw existingError;
    if (existingById) {
      return {
        id,
        name: (existingById.name as string) ?? normalizedName,
        position: (existingById.position as number) ?? 0,
        created_at: (existingById.created_at as string) ?? nowIso(),
        updated_at: (existingById.updated_at as string) ?? nowIso(),
      } satisfies Group;
    }
  }
  const snapshot = await getSnapshot();
  // On replay the group is already in the local snapshot.
  const position = snapshot.groups.find((group) => group.id === id)?.position ?? snapshot.groups.length;
  const timestamp = nowIso();
  const row: GroupRow = {
    id,
    user_id: userId,
    name: normalizedName,
    position,
    deleted_at: null,
    created_at: timestamp,
    updated_at: timestamp,
  };
  let error = (await supabase.from("groups").insert(row)).error;
  if (error && isMissingColumnOrRelationError(error)) {
    error = (
      await supabase.from("groups").insert({
        id,
        user_id: userId,
        name: normalizedName,
        position,
        created_at: timestamp,
        updated_at: timestamp,
      })
    ).error;
  }
  if (error) throw toRepositoryError("create the group", error);
  void writeRemoteActivity("group", id, "created", `Created group "${normalizedName}".`, {
    name: normalizedName,
  });
  return {
    id,
    name: normalizedName,
    position,
    created_at: timestamp,
    updated_at: timestamp,
  } satisfies Group;
}

export async function updateGroupRemote(id: string, name: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const normalizedName = normalizeGroupNameForStore(name);
  if (!normalizedName) {
    throw new Error("Name is required and must be a non-empty string");
  }
  const userId = await requireUserId();
  const { data: remoteGroups, error: remoteGroupsError } = await supabase
    .from("groups")
    .select("id,name")
    .eq("user_id", userId);
  if (remoteGroupsError) throw toRepositoryError("rename the group", remoteGroupsError);
  const hasRemoteDuplicate = (remoteGroups ?? []).some((group) => {
    if (group.id === id) return false;
    const remoteName = typeof group.name === "string" ? group.name : "";
    return normalizeGroupNameForCompare(remoteName) === normalizeGroupNameForCompare(normalizedName);
  });
  if (hasRemoteDuplicate) {
    throw new Error(
      "A group with this name already exists (including in Trash). Restore or permanently delete it first."
    );
  }
  const timestamp = nowIso();
  const { data: updated, error } = await supabase
    .from("groups")
    .update({ name: normalizedName, updated_at: timestamp })
    .eq("id", id)
    .select("updated_at")
    .maybeSingle();
  if (error) throw toRepositoryError("rename the group", error);
  if (!updated) throw new Error("Group not found.");
  await writeRemoteActivity("group", id, "updated", `Renamed group to "${normalizedName}".`, {
    name: normalizedName,
  });
  return updated.updated_at as string;
}

export async function reorderRemote(table: VersionedTable, items: Array<{ id: string; position: number }>) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const sb = supabase;
  const positions = new Map(items.map((item) => [item.id, item.position]));
  const versions = new Map<string, { version: string; previous?: string }>();
  let failure: unknown = null;
  for (const ids of chunk([...positions.keys()])) {
    const current = await sb.from(table).select("id,position,updated_at").in("id", ids);
    if (current.error) throw current.error;
    await Promise.all(
      (current.data ?? [])
        .filter((row) => row.position !== positions.get(row.id as string))
        .map(async (row) => {
          const { data, error } = await sb
            .from(table)
            .update({ position: positions.get(row.id as string), updated_at: nowIso() })
            .eq("id", row.id)
            .select("updated_at")
            .maybeSingle();
          if (error) failure ??= error;
          else if (data) {
            versions.set(row.id as string, {
              version: data.updated_at as string,
              previous: row.updated_at as string,
            });
          }
        })
    );
  }
  // Even when some rows failed, the others did change on the server.
  await adoptServerVersions(table, versions);
  if (failure) throw failure;
}

export async function createTodoRemote(
  groupId: string,
  title: string,
  description: string | undefined,
  options: Record<string, unknown> | undefined,
  id: string,
  isReplay = false
) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const userId = await requireUserId();
  const normalizedTitle = normalizeTodoTitleForStore(title);
  if (!normalizedTitle) {
    throw new Error("Title is required and must be a non-empty string");
  }
  // Idempotent replay: if a previous attempt already inserted this row by client
  // id, return it instead of failing on our own row.
  if (isReplay) {
    const { data: existingById, error: existingError } = await supabase
      .from("todos")
      .select("*")
      .eq("id", id)
      .maybeSingle();
    if (existingError) throw existingError;
    if (existingById) {
      const { user_id: _existingUserId, ...existingTodo } = existingById as TodoRow;
      return existingTodo;
    }
  }
  const snapshot = await getSnapshot();
  const groupTodos = snapshot.todos.filter((todo) => todo.group_id === groupId && !todo.deleted_at);
  // On replay the task is already in the local snapshot.
  const position = snapshot.todos.find((todo) => todo.id === id)?.position ?? groupTodos.length;
  const timestamp = nowIso();
  const row: TodoRow = {
    id,
    user_id: userId,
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
    position,
    deleted_at: null,
    created_at: timestamp,
    updated_at: timestamp,
  };
  let error = (await supabase.from("todos").insert(row)).error;
  if (error && isMissingColumnOrRelationError(error)) {
    error = (
      await supabase.from("todos").insert({
        id,
        user_id: userId,
        group_id: groupId,
        title: normalizedTitle,
        description: description ?? null,
        high_priority: options?.high_priority ? 1 : 0,
        reminder_at: (options?.reminder_at as string | null | undefined) ?? null,
        is_completed: 0,
        completed_at: null,
        position,
        created_at: timestamp,
        updated_at: timestamp,
      })
    ).error;
  }
  if (error) throw toRepositoryError("create the task", error);
  void writeRemoteActivity("todo", id, "created", `Created task "${normalizedTitle}".`, {
    title: normalizedTitle,
    group_id: groupId,
  });
  const { user_id: _userId, ...todo } = row;
  return todo;
}

export async function updateTodoRemote(id: string, data: Record<string, unknown>) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const { data: currentTodo, error: currentTodoError } = await supabase
    .from("todos")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (currentTodoError) throw toRepositoryError("update the task", currentTodoError);
  if (!currentTodo) throw new Error("Task not found.");
  const currentGroupId = currentTodo.group_id as string;
  const currentUserId = currentTodo.user_id as string;
  const timestamp = nowIso();
  const patch: Record<string, unknown> = { ...data, updated_at: timestamp };
  if ("title" in patch && patch.title !== undefined) {
    if (typeof patch.title !== "string" || !patch.title.trim()) {
      throw new Error("Title must be a non-empty string");
    }
    patch.title = normalizeTodoTitleForStore(patch.title);
    const normalizedTitleCompare = normalizeTodoTitleForCompare(patch.title as string);
    const { data: remoteTodos, error: remoteTodosError } = await supabase
      .from("todos")
      .select("id,title")
      .eq("user_id", currentUserId)
      .eq("group_id", currentGroupId)
      .is("deleted_at", null);
    if (remoteTodosError) throw toRepositoryError("update the task", remoteTodosError);
    const hasRemoteDuplicate = (remoteTodos ?? []).some((todo) => {
      if (todo.id === id) return false;
      const remoteTitle = typeof todo.title === "string" ? todo.title : "";
      return normalizeTodoTitleForCompare(remoteTitle) === normalizedTitleCompare;
    });
    if (hasRemoteDuplicate) {
      throw new Error("A to-do with this title already exists in this group");
    }
  }
  if ("high_priority" in patch) {
    patch.high_priority = patch.high_priority ? 1 : 0;
  }
  if ("recurrence_rule" in patch) {
    patch.recurrence_enabled = patch.recurrence_rule ? 1 : 0;
  }
  const { data: updated, error } = await supabase
    .from("todos")
    .update(patch)
    .eq("id", id)
    .select("*")
    .maybeSingle();
  if (error) throw toRepositoryError("update the task", error);
  if (!updated) throw new Error("Task not found.");
  await writeRemoteActivity("todo", id, "updated", "Updated task details.", patch);
  const { user_id: _userId, ...todo } = updated as TodoRow;
  return todo;
}

export async function setTodoCompletionRemote(
  id: string,
  completed: boolean,
  // Changes worked out when the user acted offline; replayed exactly as shown.
  queuedChanges?: TodoChanges
) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const { data, error } = await supabase.from("todos").select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("Task not found.");
  const current = data as TodoRow;

  let changes = queuedChanges;
  if (!changes) {
    const snapshot = await maybeRefreshRemote();
    if (completed) assertNotBlocked(snapshot, id);
    changes = completionChanges(current, completed, isInConnection(snapshot, id));
  }
  const patch = { ...changes, updated_at: nowIso() };
  const { data: updated, error: updateError } = await supabase
    .from("todos")
    .update(patch)
    .eq("id", id)
    .select("*")
    .maybeSingle();
  if (updateError) throw updateError;
  if (!updated) throw new Error("Task not found.");
  const rolledForward = completed && changes.is_completed === 0;
  await writeRemoteActivity(
    "todo",
    id,
    completed ? "completed" : "reopened",
    rolledForward
      ? `Completed "${current.title}" and moved it to its next date.`
      : completed
      ? `Completed "${current.title}".`
      : `Reopened "${current.title}".`,
    patch
  );
  const { user_id: _userId, ...todo } = updated as TodoRow;
  return todo;
}

export async function fetchTodoRow(id: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const { data, error } = await supabase.from("todos").select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  return data as TodoRow | null;
}

export async function deleteTodoRemote(id: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  await remoteRemoveTodoFromConnection(id);
  const patch = { deleted_at: nowIso(), updated_at: nowIso() };
  const { error } = await supabase.from("todos").update(patch).eq("id", id);
  if (error) throw error;
  await writeRemoteActivity("todo", id, "deleted", "Moved task to trash.", patch);
}

export async function createConnectionRemote(
  todoIds: string[],
  name?: string,
  kind: ConnectionKind = "sequence",
  id: string = crypto.randomUUID()
) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  ensureConnectionSizeAllowed(kind, todoIds.length);
  const userId = await requireUserId();
  // Idempotent replay: if this connection was already created by a prior attempt
  // (by client id), return it rather than failing the one-connection-per-task rule
  // against the very items we already linked.
  const { data: existingConnection, error: existingConnectionError } = await supabase
    .from("connections")
    .select("id")
    .eq("id", id)
    .is("deleted_at", null)
    .maybeSingle();
  if (existingConnectionError) throw existingConnectionError;
  // Without items, the earlier attempt stopped halfway; finish it below.
  if (existingConnection && (await fetchConnectionItemsForConnection(id)).length > 0) {
    return remoteBuildConnection(id);
  }
  const existing = await Promise.all(todoIds.map((todoId) => findConnectionRowByTodoId(todoId)));
  if (existing.some(Boolean)) {
    throw new Error("A task can only belong to one connection.");
  }

  const timestamp = nowIso();
  const row: ConnectionRow = {
    id,
    user_id: userId,
    name: name ?? null,
    kind,
    created_at: timestamp,
    updated_at: timestamp,
    deleted_at: null,
  };
  if (!existingConnection) {
    const { error } = await supabase.from("connections").insert(row);
    if (error) throw error;
  }
  const itemRows: ConnectionItemRow[] = todoIds.map((todoId, index) => ({
    id: crypto.randomUUID(),
    connection_id: id,
    todo_id: todoId,
    parent_todo_id: kind === "branch" ? (index === 0 ? null : todoIds[0] ?? null) : null,
    position: index,
    created_at: timestamp,
  }));
  await insertConnectionItemRows(itemRows);
  await writeRemoteActivity("connection", id, "created", `Created a ${kind} connection.`, {
    todoIds,
    name: name ?? null,
    kind,
  });
  return remoteBuildConnection(id);
}

export async function updateConnectionRemote(id: string, data: Record<string, unknown>) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const { error } = await supabase
    .from("connections")
    .update({ ...data, updated_at: nowIso() })
    .eq("id", id);
  if (error) throw error;
  await writeRemoteActivity("connection", id, "updated", "Updated connection details.", data);
}

export async function addConnectionItemRemote(connectionId: string, todoId: string, parentTodoId?: string | null) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const existingConnectionId = await findConnectionRowByTodoId(todoId);
  if (existingConnectionId) {
    throw new Error("This task is already in another connection.");
  }
  const { data: connectionRow, error: connectionError } = await supabase
    .from("connections")
    .select("kind")
    .eq("id", connectionId)
    .maybeSingle();
  if (connectionError) throw connectionError;
  if (!connectionRow) throw new Error("Connection not found.");
  const items = (await fetchConnectionItemsForConnection(connectionId)).map((item) => ({
    todo_id: item.todo_id,
    parent_todo_id: item.parent_todo_id,
    position: item.position,
  }));
  ensureConnectionSizeAllowed(connectionRow.kind as ConnectionKind, items.length + 1);
  let nextPosition = ((items[items.length - 1]?.position as number | undefined) ?? -1) + 1;
  let normalizedParentTodoId: string | null = null;

  if ((connectionRow.kind as ConnectionKind) === "branch") {
    if (!parentTodoId) {
      throw new Error("parentTodoId is required when adding to a branch tree.");
    }
    normalizedParentTodoId = parentTodoId;
    const parent = items.find((item) => item.todo_id === parentTodoId);
    if (!parent) {
      throw new Error("Branch parent was not found in this connection.");
    }
    const directChildren = items.filter(
      (item) => getEffectiveBranchParentTodoId(items, item) === parentTodoId
    );
    if (directChildren.length >= MAX_BRANCH_CHILDREN) {
      throw new Error(`Branch nodes can have at most ${MAX_BRANCH_CHILDREN} children.`);
    }
    const byTodoId = new Map(items.map((item) => [item.todo_id, item] as const));
    let parentDepth = 1;
    let cursorParentId = getEffectiveBranchParentTodoId(items, parent);
    while (cursorParentId) {
      parentDepth += 1;
      const ancestor = byTodoId.get(cursorParentId);
      cursorParentId = ancestor ? getEffectiveBranchParentTodoId(items, ancestor) : null;
    }
    if (parentDepth + 1 > MAX_BRANCH_DEPTH) {
      throw new Error(`Branch connections can have at most depth ${MAX_BRANCH_DEPTH}.`);
    }
    const descendants = new Set<string>();
    const collectDescendants = (currentTodoId: string) => {
      for (const child of items
        .filter((item) => getEffectiveBranchParentTodoId(items, item) === currentTodoId)
        .sort((a, b) => a.position - b.position)) {
        descendants.add(child.todo_id);
        collectDescendants(child.todo_id);
      }
    };
    collectDescendants(parentTodoId);
    nextPosition =
      Math.max(
        parent.position,
        ...items.filter((item) => item.todo_id === parentTodoId || descendants.has(item.todo_id)).map((item) => item.position)
      ) + 1;

    const rowsToShift = items
      .filter((item) => item.position >= nextPosition)
      .sort((first, second) => second.position - first.position);
    for (const row of rowsToShift) {
      const { error: shiftError } = await supabase
        .from("connection_items")
        .update({ position: row.position + 1 })
        .eq("connection_id", connectionId)
        .eq("todo_id", row.todo_id);
      if (shiftError) throw shiftError;
    }
  }

  await insertConnectionItemRows([{
    id: crypto.randomUUID(),
    connection_id: connectionId,
    todo_id: todoId,
    parent_todo_id: normalizedParentTodoId,
    position: nextPosition,
    created_at: nowIso(),
  }]);
  await writeRemoteActivity("connection", connectionId, "item_added", "Added a task to the connection.", {
    todoId,
  });
}

export async function mergeConnectionsRemote(fromTodoId: string, toTodoId: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const sourceMatches = await listConnectionRowIdsByTodoId(fromTodoId);
  const targetMatches = await listConnectionRowIdsByTodoId(toTodoId);

  if (sourceMatches.length > 1) {
    throw new Error("Selected source task belongs to multiple connections. Choose a chain endpoint.");
  }
  if (targetMatches.length > 1) {
    throw new Error("Selected target task belongs to multiple connections. Choose a chain endpoint.");
  }

  const fromConnectionId = sourceMatches[0];
  const toConnectionId = targetMatches[0];
  if (!fromConnectionId || !toConnectionId) {
    throw new Error("Both tasks must already belong to a connection to merge them.");
  }
  if (fromConnectionId === toConnectionId) {
    return remoteBuildConnection(fromConnectionId);
  }

  const { data: connectionRows, error: connectionRowsError } = await supabase
    .from("connections")
    .select("id,kind,created_at")
    .in("id", [fromConnectionId, toConnectionId]);
  if (connectionRowsError) throw connectionRowsError;

  const sourceConnection = (connectionRows ?? []).find((row) => row.id === fromConnectionId);
  const targetConnection = (connectionRows ?? []).find((row) => row.id === toConnectionId);
  if (!sourceConnection || !targetConnection) {
    throw new Error("One of the connections was not found.");
  }
  if (sourceConnection.kind === "branch" || targetConnection.kind === "branch") {
    throw new Error("Merging existing branch trees is not supported. Attach new child tasks directly to a branch node.");
  }

  const { data: sourceItems, error: sourceItemsError } = await supabase
    .from("connection_items")
    .select("todo_id")
    .eq("connection_id", fromConnectionId)
    .order("position", { ascending: true });
  if (sourceItemsError) throw sourceItemsError;

  const { data: targetItems, error: targetItemsError } = await supabase
    .from("connection_items")
    .select("todo_id")
    .eq("connection_id", toConnectionId)
    .order("position", { ascending: true });
  if (targetItemsError) throw targetItemsError;

  const mergeInputs = [
    {
      id: sourceConnection.id,
      kind: sourceConnection.kind as ConnectionKind,
      created_at: sourceConnection.created_at as string,
      anchorTodoId: fromTodoId,
      todoIds: (sourceItems ?? []).map((item) => item.todo_id as string),
    },
    {
      id: targetConnection.id,
      kind: targetConnection.kind as ConnectionKind,
      created_at: targetConnection.created_at as string,
      anchorTodoId: toTodoId,
      todoIds: (targetItems ?? []).map((item) => item.todo_id as string),
    },
  ].sort((a, b) => {
    const createdAtCompare = a.created_at.localeCompare(b.created_at);
    if (createdAtCompare !== 0) return createdAtCompare;
    return a.id.localeCompare(b.id);
  });

  const primary = mergeInputs[0]!;
  const secondary = mergeInputs[1]!;

  const allTodoIds = buildMergedTodoIds(
    primary.todoIds,
    secondary.todoIds,
    primary.anchorTodoId,
    secondary.anchorTodoId,
    primary.kind
  );

  const { error: unlinkError } = await supabase
    .from("connection_items")
    .delete()
    .in("connection_id", [primary.id, secondary.id]);
  if (unlinkError) throw unlinkError;
  const { error: retireError } = await supabase
    .from("connections")
    .update({ deleted_at: nowIso(), updated_at: nowIso() })
    .eq("id", secondary.id);
  if (retireError) throw retireError;

  const rows: ConnectionItemRow[] = allTodoIds.map((todoId, index) => ({
    id: crypto.randomUUID(),
    connection_id: primary.id,
    todo_id: todoId,
    parent_todo_id: null,
    position: index,
    created_at: nowIso(),
  }));
  await insertConnectionItemRows(rows);
  await writeRemoteActivity("connection", primary.id, "merged", "Merged two connections.", {
    fromTodoId,
    toTodoId,
  });
  return remoteBuildConnection(primary.id);
}

export async function cutConnectionRemote(connectionId: string, fromTodoId: string, toTodoId: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const { data: connectionRow, error: connectionError } = await supabase
    .from("connections")
    .select("kind")
    .eq("id", connectionId)
    .maybeSingle();
  if (connectionError) throw connectionError;
  if (connectionRow?.kind === "branch") {
    throw new Error("Cut is not supported for branch trees. Remove a leaf branch node instead.");
  }
  const items = await fetchConnectionItemsForConnection(connectionId);
  const firstIndex = items.findIndex((item) => item.todo_id === fromTodoId);
  const secondIndex = items.findIndex((item) => item.todo_id === toTodoId);
  if (firstIndex === -1 || secondIndex === -1 || Math.abs(firstIndex - secondIndex) !== 1) {
    throw new Error("Only adjacent items can be cut.");
  }
  const splitIndex = Math.max(firstIndex, secondIndex);
  const left = items.slice(0, splitIndex);
  const right = items.slice(splitIndex);

  const { error: unlinkError } = await supabase
    .from("connection_items")
    .delete()
    .eq("connection_id", connectionId);
  if (unlinkError) throw unlinkError;
  if (left.length >= 2) {
    await insertConnectionItemRows(
      left.map((item, index) => ({
        id: crypto.randomUUID(),
        connection_id: connectionId,
        todo_id: item.todo_id,
        parent_todo_id: item.parent_todo_id ?? null,
        position: index,
        created_at: nowIso(),
      }))
    );
  } else {
    await supabase
      .from("connections")
      .update({ deleted_at: nowIso(), updated_at: nowIso() })
      .eq("id", connectionId);
  }

  let rightConnection: Connection | null = null;
  if (right.length >= 2) {
    rightConnection = await createConnectionRemote(
      right.map((item) => item.todo_id),
      undefined,
      "sequence"
    );
  }
  await writeRemoteActivity("connection", connectionId, "cut", "Cut a connection into separate paths.", {
    fromTodoId,
    toTodoId,
  });
  return {
    left: left.length >= 2 ? await remoteBuildConnection(connectionId) : null,
    right: rightConnection,
  };
}

export async function reorderConnectionItemsRemote(connectionId: string, todoIds: string[]) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const sb = supabase;
  const rows = await fetchConnectionItemsForConnection(connectionId);
  const rowByTodoId = new Map(rows.map((row) => [row.todo_id, row]));
  const results = await Promise.all(
    todoIds.map(async (todoId, position) => {
      const row = rowByTodoId.get(todoId);
      if (!row || row.position === position) return null;
      return sb.from("connection_items").update({ position }).eq("id", row.id);
    })
  );
  const failed = results.find((result) => result?.error);
  if (failed) throw failed.error;
}

export async function removeConnectionItemRemote(connectionId: string, todoId: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const { data: connectionRow, error: connectionError } = await supabase
    .from("connections")
    .select("kind")
    .eq("id", connectionId)
    .maybeSingle();
  if (connectionError) throw connectionError;
  const items = await fetchConnectionItemsForConnection(connectionId);
  if (connectionRow?.kind === "branch") {
    const target = items.find((item) => item.todo_id === todoId);
    if (!target) throw new Error("Task is not part of this connection.");
    if (getEffectiveBranchParentTodoId(items, target) == null) {
      throw new Error("Cannot remove the root of a branch tree.");
    }
    if (items.some((item) => getEffectiveBranchParentTodoId(items, item) === todoId)) {
      throw new Error("Remove child branches first. Only leaf branch nodes can be removed.");
    }
  }
  const { error: deleteError } = await supabase
    .from("connection_items")
    .delete()
    .eq("connection_id", connectionId)
    .eq("todo_id", todoId);
  if (deleteError) throw deleteError;

  const remaining = items.filter((item) => item.todo_id !== todoId);
  for (let index = 0; index < remaining.length; index += 1) {
    const row = remaining[index]!;
    const { error: updateError } = await supabase
      .from("connection_items")
      .update({ position: index })
      .eq("id", row.id);
    if (updateError) throw updateError;
  }
  await remoteCleanupConnection(connectionId);
}

export async function deleteConnectionRemote(id: string) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  await supabase.from("connection_items").delete().eq("connection_id", id);
  const { error } = await supabase
    .from("connections")
    .update({ deleted_at: nowIso(), updated_at: nowIso() })
    .eq("id", id);
  if (error) throw error;
  await writeRemoteActivity("connection", id, "deleted", "Deleted a connection.");
}
