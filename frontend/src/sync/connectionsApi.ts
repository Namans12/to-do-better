/** Connections, as the rest of the app uses them. */
import type { Connection, ConnectionItem, ConnectionKind } from "../types";
import { isBrowserOnline } from "./config";
import { nowIso } from "./rows";
import {
  MAX_BRANCH_CHILDREN,
  buildConnectionProgress,
  ensureConnectionSizeAllowed,
  getEffectiveBranchParentTodoId,
} from "./snapshotModel";
import {
  fetchRemoteSnapshot,
  getSnapshot,
  maybeRefreshRemote,
  mutateSnapshot,
  queueOperation,
} from "./snapshotStore";
import {
  addConnectionItemRemote,
  buildMergedTodoIds,
  createConnectionRemote,
  cutConnectionRemote,
  deleteConnectionRemote,
  mergeConnectionsRemote,
  removeConnectionItemRemote,
  reorderConnectionItemsRemote,
  updateConnectionRemote,
} from "./remoteChanges";
import { flushPendingOperations, withOfflineFallback } from "./pendingQueue";

export const syncedConnectionsApi = {
  list: async () => (await maybeRefreshRemote()).connections,
  get: async (id: string) => (await maybeRefreshRemote()).connections.find((connection) => connection.id === id) ?? null,
  create: async (
    todoIds: string[],
    name?: string,
    kind?: ConnectionKind,
    id: string = crypto.randomUUID()
  ) =>
    withOfflineFallback(
      async () => {
        const connection = await createConnectionRemote(todoIds, name, kind, id);
        await mutateSnapshot((draft) => {
          const existingIndex = draft.connections.findIndex((item) => item.id === connection.id);
          if (existingIndex >= 0) {
            draft.connections[existingIndex] = connection;
          } else {
            draft.connections.push(connection);
          }
        });
        return connection;
      },
      async () => {
        const snapshot = await getSnapshot();
        const normalizedKind = kind ?? "sequence";
        ensureConnectionSizeAllowed(normalizedKind, todoIds.length);
        const todoById = new Map(snapshot.todos.map((todo) => [todo.id, todo]));
        for (const todoId of todoIds) {
          if (snapshot.connections.some((connection) => connection.items.some((item) => item.todo_id === todoId))) {
            throw new Error("A task can only belong to one connection.");
          }
        }
        const connection: Connection = {
          id,
          name: name ?? null,
          kind: normalizedKind,
          items: todoIds.map((todoId, index) => {
            const todo = todoById.get(todoId);
            if (!todo) throw new Error("Task not found.");
            return {
              id: crypto.randomUUID(),
              todo_id: todo.id,
              parent_todo_id: normalizedKind === "branch" ? (index === 0 ? null : todoIds[0] ?? null) : null,
              title: todo.title,
              is_completed: todo.is_completed,
              high_priority: todo.high_priority,
              completed_at: todo.completed_at,
              created_at: todo.created_at,
              position: index,
            };
          }),
          progress: buildConnectionProgress(normalizedKind, []),
          is_fully_complete: false,
          created_at: nowIso(),
        };
        connection.progress = buildConnectionProgress(connection.kind, connection.items);
        await mutateSnapshot((draft) => {
          draft.connections.push(connection);
        });
        await queueOperation({
          kind: "connection.create",
          payload: { id: connection.id, todoIds, name, kind },
        });
        return connection;
      }
    ),
  update: async (id: string, data: { name?: string | null; kind?: ConnectionKind }) =>
    withOfflineFallback(
      async () => {
        if (data.kind === "branch") {
          const snapshot = await getSnapshot();
          const current = snapshot.connections.find((connection) => connection.id === id);
          if (!current) throw new Error("Connection not found.");
          ensureConnectionSizeAllowed("branch", current.items.length);
        }
        await updateConnectionRemote(id, data);
        const snapshot = await getSnapshot();
        const current = snapshot.connections.find((connection) => connection.id === id);
        if (!current) throw new Error("Connection not found.");
        const next = {
          ...current,
          ...data,
          progress: buildConnectionProgress(data.kind ?? current.kind, current.items),
        };
        await mutateSnapshot((draft) => {
          draft.connections = draft.connections.map((connection) =>
            connection.id === id ? next : connection
          );
        });
        return next;
      },
      async () => {
        const snapshot = await getSnapshot();
        const current = snapshot.connections.find((connection) => connection.id === id);
        if (!current) throw new Error("Connection not found.");
        if (data.kind === "branch") {
          ensureConnectionSizeAllowed("branch", current.items.length);
        }
        const next: Connection = { ...current, ...data };
        await mutateSnapshot((draft) => {
          draft.connections = draft.connections.map((connection) =>
            connection.id === id ? next : connection
          );
        });
        await queueOperation({
          kind: "connection.update",
          // No baseUpdatedAt: the cached connection doesn't carry updated_at, and
          // passing created_at made the conflict check treat almost every
          // offline rename/kind-change as stale and silently drop it. Without a
          // base timestamp the replay applies the change (last-write-wins).
          payload: { id, data },
        });
        return next;
      }
    ),
  addItem: async (connectionId: string, todoId: string, parentTodoId?: string | null) =>
    withOfflineFallback(
      async () => {
        await addConnectionItemRemote(connectionId, todoId, parentTodoId);
        const snapshot = await getSnapshot();
        const todo = snapshot.todos.find((item) => item.id === todoId);
        if (!todo) throw new Error("Task not found.");
        // Captured so the caller (GraphView) can merge the result straight
        // into state instead of doing a full connections.list() refetch just
        // to pick up the one connection that changed.
        let updatedConnection: Connection | null = null;
        await mutateSnapshot((draft) => {
          draft.connections = draft.connections.map((connection) => {
            if (connection.id !== connectionId) return connection;
            ensureConnectionSizeAllowed(connection.kind, connection.items.length + 1);
            const items = [...connection.items];
            let insertPosition = items.length;
            let normalizedParentTodoId: string | null = null;
            if (connection.kind === "branch") {
              if (!parentTodoId) throw new Error("parentTodoId is required when adding to a branch tree.");
              normalizedParentTodoId = parentTodoId;
              const directChildren = items.filter(
                (item) => getEffectiveBranchParentTodoId(items, item) === parentTodoId
              );
              if (directChildren.length >= MAX_BRANCH_CHILDREN) {
                throw new Error(`Branch nodes can have at most ${MAX_BRANCH_CHILDREN} children.`);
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
              const parent = items.find((item) => item.todo_id === parentTodoId);
              if (!parent) throw new Error("Branch parent was not found in this connection.");
              insertPosition =
                Math.max(
                  parent.position,
                  ...items.filter((item) => item.todo_id === parentTodoId || descendants.has(item.todo_id)).map((item) => item.position)
                ) + 1;
            }
            const shifted = items.map((item) =>
              item.position >= insertPosition ? { ...item, position: item.position + 1 } : item
            );
            const nextItem = {
              id: crypto.randomUUID(),
              todo_id: todoId,
              parent_todo_id: normalizedParentTodoId,
              title: todo.title,
              is_completed: todo.is_completed,
              high_priority: todo.high_priority,
              completed_at: todo.completed_at,
              created_at: todo.created_at,
              position: insertPosition,
            };
            const itemsNext = [...shifted, nextItem].sort((a, b) => a.position - b.position);
            const next = {
              ...connection,
              items: itemsNext,
              progress: buildConnectionProgress(connection.kind, itemsNext),
              is_fully_complete: itemsNext.length > 0 && itemsNext.every((item) => item.is_completed === 1),
            };
            updatedConnection = next;
            return next;
          });
        });
        if (!updatedConnection) throw new Error("Connection not found.");
        return updatedConnection;
      },
      async () => {
        const snapshot = await getSnapshot();
        const todo = snapshot.todos.find((item) => item.id === todoId);
        if (!todo) throw new Error("Task not found.");
        if (snapshot.connections.some((connection) => connection.items.some((item) => item.todo_id === todoId))) {
          throw new Error("This task is already in another connection.");
        }
        let updatedConnection: Connection | null = null;
        await mutateSnapshot((draft) => {
          draft.connections = draft.connections.map((connection) => {
            if (connection.id !== connectionId) return connection;
            ensureConnectionSizeAllowed(connection.kind, connection.items.length + 1);
            const items = [...connection.items];
            let insertPosition = items.length;
            let normalizedParentTodoId: string | null = null;
            if (connection.kind === "branch") {
              if (!parentTodoId) throw new Error("parentTodoId is required when adding to a branch tree.");
              normalizedParentTodoId = parentTodoId;
              const directChildren = items.filter(
                (item) => getEffectiveBranchParentTodoId(items, item) === parentTodoId
              );
              if (directChildren.length >= MAX_BRANCH_CHILDREN) {
                throw new Error(`Branch nodes can have at most ${MAX_BRANCH_CHILDREN} children.`);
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
              const parent = items.find((item) => item.todo_id === parentTodoId);
              if (!parent) throw new Error("Branch parent was not found in this connection.");
              insertPosition =
                Math.max(
                  parent.position,
                  ...items.filter((item) => item.todo_id === parentTodoId || descendants.has(item.todo_id)).map((item) => item.position)
                ) + 1;
            }
            const shifted = items.map((item) =>
              item.position >= insertPosition ? { ...item, position: item.position + 1 } : item
            );
            const itemsNext = [
              ...shifted,
              {
                id: crypto.randomUUID(),
                todo_id: todoId,
                parent_todo_id: normalizedParentTodoId,
                title: todo.title,
                is_completed: todo.is_completed,
                high_priority: todo.high_priority,
                completed_at: todo.completed_at,
                created_at: todo.created_at,
                position: insertPosition,
              },
            ].sort((a, b) => a.position - b.position);
            const next = {
              ...connection,
              items: itemsNext,
              progress: buildConnectionProgress(connection.kind, itemsNext),
            };
            updatedConnection = next;
            return next;
          });
        });
        await queueOperation({
          kind: "connection.addItem",
          payload: { connectionId, todoId, parentTodoId: parentTodoId ?? null },
        });
        if (!updatedConnection) throw new Error("Connection not found.");
        return updatedConnection;
      }
    ),
  merge: async (fromTodoId: string, toTodoId: string) =>
    withOfflineFallback(
      async () => {
        await mergeConnectionsRemote(fromTodoId, toTodoId);
        // Refresh entire snapshot from Supabase to ensure all connections are rebuilt with correct ordering
        await fetchRemoteSnapshot();
        const connection = (await getSnapshot()).connections.find(
          (c) => c.items.some((item) => item.todo_id === fromTodoId) && c.items.some((item) => item.todo_id === toTodoId)
        );
        if (!connection) throw new Error("Merged connection not found after refresh.");
        return connection;
      },
      async () => {
        const snapshot = await getSnapshot();
        const fromConnection = snapshot.connections.find((connection) =>
          connection.items.some((item) => item.todo_id === fromTodoId)
        );
        const toConnection = snapshot.connections.find((connection) =>
          connection.items.some((item) => item.todo_id === toTodoId)
        );

        const fromMatches = snapshot.connections.filter((connection) =>
          connection.items.some((item) => item.todo_id === fromTodoId)
        );
        const toMatches = snapshot.connections.filter((connection) =>
          connection.items.some((item) => item.todo_id === toTodoId)
        );
        if (fromMatches.length > 1) {
          throw new Error("Selected source task belongs to multiple connections. Choose a chain endpoint.");
        }
        if (toMatches.length > 1) {
          throw new Error("Selected target task belongs to multiple connections. Choose a chain endpoint.");
        }

        if (!fromConnection || !toConnection) {
          throw new Error("Both tasks must already belong to a connection.");
        }
        if (fromConnection.id === toConnection.id) return fromConnection;
        if (fromConnection.kind === "branch" || toConnection.kind === "branch") {
          throw new Error("Merging existing branch trees is not supported. Attach new child tasks directly to a branch node.");
        }

        const mergeInputs = [
          {
            connection: fromConnection,
            anchorTodoId: fromTodoId,
            todoIds: fromConnection.items.map((item) => item.todo_id),
          },
          {
            connection: toConnection,
            anchorTodoId: toTodoId,
            todoIds: toConnection.items.map((item) => item.todo_id),
          },
        ].sort((a, b) => {
          const createdAtCompare = a.connection.created_at.localeCompare(b.connection.created_at);
          if (createdAtCompare !== 0) return createdAtCompare;
          return a.connection.id.localeCompare(b.connection.id);
        });

        const primary = mergeInputs[0]!;
        const secondary = mergeInputs[1]!;

        const mergedTodoIds = buildMergedTodoIds(
          primary.todoIds,
          secondary.todoIds,
          primary.anchorTodoId,
          secondary.anchorTodoId,
          primary.connection.kind
        );

        const connectionItems = [...primary.connection.items, ...secondary.connection.items];
        const mergedItems = mergedTodoIds.map((todoId, index) => {
          const item = connectionItems.find((connectionItem) => connectionItem.todo_id === todoId);
          if (!item) {
            throw new Error("Failed to assemble merged connection.");
          }
          return {
            ...item,
            position: index,
          };
        });

        const merged = {
          ...primary.connection,
          items: mergedItems,
          progress: buildConnectionProgress(primary.connection.kind, mergedItems),
        };
        await mutateSnapshot((draft) => {
          draft.connections = draft.connections
            .filter((connection) => connection.id !== secondary.connection.id)
            .map((connection) => (connection.id === primary.connection.id ? merged : connection));
        });
        await queueOperation({
          kind: "connection.merge",
          payload: {
            fromTodoId,
            toTodoId,
            keptId: primary.connection.id,
            mergedId: secondary.connection.id,
          },
        });
        return merged;
      }
    ),
  cut: async (connectionId: string, fromTodoId: string, toTodoId: string) => {
    if (!isBrowserOnline()) {
      throw new Error("Cut is only available while online in sync mode.");
    }
    // Has no offline version, so earlier changes are sent first instead.
    await flushPendingOperations();
    const result = await cutConnectionRemote(connectionId, fromTodoId, toTodoId);
    await fetchRemoteSnapshot();
    return result;
  },
  reorderItems: async (connectionId: string, todoIds: string[]) =>
    withOfflineFallback(
      async () => {
        await reorderConnectionItemsRemote(connectionId, todoIds);
        const snapshot = await getSnapshot();
        const connection = snapshot.connections.find((item) => item.id === connectionId);
        if (!connection) throw new Error("Connection not found.");
        const itemByTodoId = new Map(connection.items.map((item) => [item.todo_id, item]));
        const items = todoIds
          .map((todoId, index) => {
            const item = itemByTodoId.get(todoId);
            return item ? { ...item, position: index } : null;
          })
          .filter(Boolean) as ConnectionItem[];
        const next = {
          ...connection,
          items,
          progress: buildConnectionProgress(connection.kind, items),
          is_fully_complete: items.length > 0 && items.every((item) => item.is_completed === 1),
        };
        await mutateSnapshot((draft) => {
          draft.connections = draft.connections.map((item) => (item.id === connectionId ? next : item));
        });
        return next;
      },
      async () => {
        const snapshot = await getSnapshot();
        const connection = snapshot.connections.find((item) => item.id === connectionId);
        if (!connection) throw new Error("Connection not found.");
        const itemByTodoId = new Map(connection.items.map((item) => [item.todo_id, item]));
        const items = todoIds
          .map((todoId, index) => {
            const item = itemByTodoId.get(todoId);
            return item ? { ...item, position: index } : null;
          })
          .filter(Boolean) as ConnectionItem[];
        const next = {
          ...connection,
          items,
          progress: buildConnectionProgress(connection.kind, items),
        };
        await mutateSnapshot((draft) => {
          draft.connections = draft.connections.map((item) => (item.id === connectionId ? next : item));
        });
        await queueOperation({
          kind: "connection.reorderItems",
          payload: { connectionId, todoIds },
        });
        return next;
      }
    ),
  removeItem: async (connectionId: string, todoId: string) =>
    withOfflineFallback(
      async () => {
        await removeConnectionItemRemote(connectionId, todoId);
        await mutateSnapshot((draft) => {
          draft.connections = draft.connections
            .map((connection) => {
              if (connection.id !== connectionId) return connection;
              if (connection.kind === "branch") {
                const target = connection.items.find((item) => item.todo_id === todoId);
                if (!target) throw new Error("Task is not part of this connection.");
                if (getEffectiveBranchParentTodoId(connection.items, target) == null) {
                  throw new Error("Cannot remove the root of a branch tree.");
                }
                if (connection.items.some((item) => getEffectiveBranchParentTodoId(connection.items, item) === todoId)) {
                  throw new Error("Remove child branches first. Only leaf branch nodes can be removed.");
                }
              }
              const items = connection.items
                .filter((item) => item.todo_id !== todoId)
                .map((item, index) => ({ ...item, position: index }));
              return {
                ...connection,
                items,
                progress: buildConnectionProgress(connection.kind, items),
                is_fully_complete: items.length > 0 && items.every((item) => item.is_completed === 1),
              };
            })
            .filter((connection) => connection.items.length >= 2);
        });
      },
      async () => {
        await mutateSnapshot((draft) => {
          draft.connections = draft.connections
            .map((connection) => {
              if (connection.id !== connectionId) return connection;
              if (connection.kind === "branch") {
                const target = connection.items.find((item) => item.todo_id === todoId);
                if (!target) throw new Error("Task is not part of this connection.");
                if (getEffectiveBranchParentTodoId(connection.items, target) == null) {
                  throw new Error("Cannot remove the root of a branch tree.");
                }
                if (connection.items.some((item) => getEffectiveBranchParentTodoId(connection.items, item) === todoId)) {
                  throw new Error("Remove child branches first. Only leaf branch nodes can be removed.");
                }
              }
              const items = connection.items
                .filter((item) => item.todo_id !== todoId)
                .map((item, index) => ({ ...item, position: index }));
              return {
                ...connection,
                items,
                progress: buildConnectionProgress(connection.kind, items),
              };
            })
            .filter((connection) => connection.items.length >= 2);
        });
        await queueOperation({
          kind: "connection.removeItem",
          payload: { connectionId, todoId },
        });
      }
    ),
  delete: async (id: string) =>
    withOfflineFallback(
      async () => {
        await deleteConnectionRemote(id);
        await mutateSnapshot((draft) => {
          draft.connections = draft.connections.filter((connection) => connection.id !== id);
        });
      },
      async () => {
        await mutateSnapshot((draft) => {
          draft.connections = draft.connections.filter((connection) => connection.id !== id);
        });
        await queueOperation({
          kind: "connection.delete",
          payload: { id },
        });
      }
    ),
};
