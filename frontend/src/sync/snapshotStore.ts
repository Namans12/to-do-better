/** The account that is signed in, its cached snapshot, and how that is refreshed. */
import type { Session } from "@supabase/supabase-js";
import type { ActivityLog, Connection } from "../types";
import { isBrowserOnline, syncDebugEnabled } from "./config";
import { readPendingOperations, readSyncSnapshot, writePendingOperation, writeSyncSnapshot } from "./idb";
import type { PendingOperation, SyncCacheSnapshot } from "./idb";
import { supabase } from "./supabase";
import {
  type ActivityRow,
  type ConnectionRow,
  type GroupRow,
  type TodoRow,
  fetchAllRows,
  fetchConnectionItemsForConnections,
  normalizeActivity,
  nowIso,
} from "./rows";
import {
  type SnapshotDraft,
  buildConnections,
  buildConnectionsFromSnapshotDraft,
  emptySnapshot,
} from "./snapshotModel";

let memorySnapshot: SyncCacheSnapshot | null = null;
export let activeSession: Session | null = null;

// Bumped whenever the signed-in account changes, so work started for one account
// can tell that it must not touch the next one's data.
export let sessionEpoch = 0;
let remoteSnapshotRequest: { epoch: number; promise: Promise<SyncCacheSnapshot> } | null = null;
let fetchSequence = 0;
let committedFetchSequence = 0;
let lastQueuedAtMs = 0;

function debugSyncLog(...args: unknown[]) {
  if (!syncDebugEnabled) return;
  console.info("[nodes-sync][repo]", ...args);
}

export function isNewerThan(candidate: string, base: string) {
  return Date.parse(candidate) > Date.parse(base);
}

export async function getSnapshot(): Promise<SyncCacheSnapshot> {
  if (memorySnapshot) return memorySnapshot;
  const epoch = sessionEpoch;
  const userId = activeSession?.user.id;
  if (!userId) return emptySnapshot();
  const stored = await readSyncSnapshot();
  if (epoch !== sessionEpoch) return getSnapshot();
  // Another account's cache is never shown. One without an owner comes from an
  // older version; claimUnownedCache() settles whose it is once we are online.
  memorySnapshot ??= stored.userId && stored.userId !== userId ? emptySnapshot(userId) : stored;
  return memorySnapshot;
}

export async function commitSnapshot(snapshot: SyncCacheSnapshot) {
  memorySnapshot = snapshot;
  await writeSyncSnapshot(snapshot);
}

export async function mutateSnapshot(mutator: (draft: SnapshotDraft) => void) {
  const current = await getSnapshot();
  const next: SyncCacheSnapshot = {
    ...current,
    groups: [...current.groups],
    todos: [...current.todos],
    connections: [...current.connections],
    activity: [...current.activity],
  };
  mutator(next);
  // Signed out in the meantime: there is no account to keep this for.
  if (!activeSession) return next;
  await commitSnapshot(next);
  return next;
}

export function activateSession(session: Session | null) {
  if (session?.user.id !== activeSession?.user.id) {
    sessionEpoch += 1;
    memorySnapshot = null;
  }
  activeSession = session;
}

const SESSION_CHECK_TIMEOUT_MS = 3_000;

/**
 * Whether requests are really made as the signed-in user. Once a login expires,
 * row-level security answers "no rows" instead of an error, which would look
 * like every task had been deleted.
 */
export async function isLoginValid() {
  if (!supabase || !activeSession) return false;
  const userId = activeSession.user.id;
  const current = supabase.auth.getSession().then(
    ({ data }) => data.session?.user.id === userId,
    () => false
  );
  // An expired login is renewed first, which can take long on a bad network.
  const timeout = new Promise<boolean>((resolve) => {
    setTimeout(() => resolve(false), SESSION_CHECK_TIMEOUT_MS);
  });
  return Promise.race([current, timeout]);
}

export async function assertLoginValid() {
  if (!(await isLoginValid())) throw new Error("Sign in to use live sync.");
}

export async function requireUserId() {
  if (!supabase) {
    throw new Error("Supabase sync is not configured.");
  }
  if (!activeSession?.user.id) {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    activateSession(data.session);
  }
  const userId = activeSession?.user.id;
  if (!userId) throw new Error("Sign in to use live sync.");
  return userId;
}

export async function fetchRemoteSnapshot() {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  const sb = supabase;
  const userId = await requireUserId();
  const epoch = sessionEpoch;
  const sequence = ++fetchSequence;

  // The id tie-break keeps pages stable when rows share a sort value.
  const fetchOwnRows = <T extends { id: string }>(table: string, orderBy: string) =>
    fetchAllRows<T>((from, to) =>
      sb
        .from(table)
        .select("*", { count: "exact" })
        .eq("user_id", userId)
        .order(orderBy, { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    );

  const [groupRows, todoRows] = await Promise.all([
    fetchOwnRows<GroupRow>("groups", "position"),
    fetchOwnRows<TodoRow>("todos", "created_at"),
  ]);

  const groups = groupRows
    .filter((group) => !group.deleted_at)
    .map(({ deleted_at: _deletedAt, user_id: _userId, ...group }) => group);
  const todos = todoRows.map(({ user_id: _userId, ...todo }) => todo);
  let connections: Connection[] | null = null;
  try {
    const connectionRows = (await fetchOwnRows<ConnectionRow>("connections", "created_at")).filter(
      (connection) => !connection.deleted_at
    );
    const itemRows = await fetchConnectionItemsForConnections(
      connectionRows.map((connection) => connection.id)
    );
    connections = buildConnections(connectionRows, itemRows, todos);
  } catch (error) {
    console.warn("Live sync connections are unavailable; keeping the cached ones.", error);
  }
  let activity: ActivityLog[] | null = null;
  try {
    const activityRes = await supabase
      .from("activity_logs")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(200);
    if (activityRes.error) {
      console.warn("Live sync activity feed is unavailable; continuing without it.", activityRes.error);
    } else {
      activity = (activityRes.data as ActivityRow[]).map(normalizeActivity);
    }
  } catch (error) {
    console.warn("Live sync activity fetch failed; continuing without it.", error);
  }

  // Checked after the requests, so that it covers all of them.
  if (epoch === sessionEpoch) await assertLoginValid();
  const pending = await readOwnPendingOperations();
  const cached = await getSnapshot();
  // Superseded: the account changed, or a refresh that started later is already in.
  if (epoch !== sessionEpoch || sequence < committedFetchSequence) return cached;
  committedFetchSequence = sequence;

  const snapshot = keepPendingChanges(
    {
      userId,
      groups,
      todos,
      connections: connections ?? cached.connections,
      activity: activity ? mergeLocalSyncActivity(activity, cached.activity) : cached.activity,
      lastSyncedAt: nowIso(),
    },
    cached,
    pending
  );
  await commitSnapshot(snapshot);
  debugSyncLog("snapshot:updated", {
    groups: snapshot.groups.length,
    todos: snapshot.todos.length,
    connections: snapshot.connections.length,
    activity: snapshot.activity.length,
  });
  return snapshot;
}

// Skipped and dropped changes are only recorded on this device, so a refresh
// must not erase the one trace of why they never synced.
function mergeLocalSyncActivity(remote: ActivityLog[], cached: ActivityLog[]) {
  return [...cached.filter((entry) => entry.entity_type === "sync"), ...remote]
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .slice(0, 200);
}

/** Lays changes that have not synced yet back over freshly fetched data. */
function keepPendingChanges(
  remote: SyncCacheSnapshot,
  local: SyncCacheSnapshot,
  pending: PendingOperation[]
): SyncCacheSnapshot {
  const written = new Set<string>();
  const removed = new Set<string>();
  for (const operation of pending) {
    for (const key of operationKeys(operation).writes) written.add(key);
    const id = operation.payload.id as string;
    if (operation.kind === "group.delete") {
      removed.add(`group:${id}`);
      for (const todo of local.todos) if (todo.group_id === id) written.add(`todo:${todo.id}`);
    } else if (operation.kind === "connection.delete") {
      removed.add(`connection:${id}`);
    } else if (operation.kind === "connection.merge" && operation.payload.mergedId) {
      removed.add(`connection:${operation.payload.mergedId as string}`);
    }
  }

  const overlay = <T extends { id: string }>(type: string, remoteRows: T[], localRows: T[]) => {
    const key = (row: T) => `${type}:${row.id}`;
    const kept = localRows.filter((row) => written.has(key(row)) && !removed.has(key(row)));
    const keptIds = new Set(kept.map((row) => row.id));
    return [...remoteRows.filter((row) => !keptIds.has(row.id) && !removed.has(key(row))), ...kept];
  };

  const snapshot = {
    ...remote,
    groups: overlay("group", remote.groups, local.groups).sort((a, b) => a.position - b.position),
    todos: overlay("todo", remote.todos, local.todos),
    connections: overlay("connection", remote.connections, local.connections),
  };
  snapshot.connections = buildConnectionsFromSnapshotDraft(snapshot);
  return snapshot;
}

export async function refreshRemoteSnapshot() {
  const epoch = sessionEpoch;
  if (remoteSnapshotRequest?.epoch === epoch) return remoteSnapshotRequest.promise;
  const request = {
    epoch,
    promise: fetchRemoteSnapshot().finally(() => {
      if (remoteSnapshotRequest === request) remoteSnapshotRequest = null;
    }),
  };
  remoteSnapshotRequest = request;
  return request.promise;
}

/** The next refresh starts anew instead of joining one that began before a change. */
export function discardRunningRefresh() {
  remoteSnapshotRequest = null;
}

export async function maybeRefreshRemote() {
  const snapshot = await getSnapshot();
  if (!supabase || !activeSession || !isBrowserOnline()) {
    return snapshot;
  }
  if (!snapshot.lastSyncedAt) {
    return refreshRemoteSnapshot();
  }
  return snapshot;
}

export async function readSyncedSnapshot() {
  return maybeRefreshRemote();
}

export async function readOwnPendingOperations() {
  const userId = activeSession?.user.id;
  if (!userId) return [];
  return (await readPendingOperations())
    .filter((operation) => operation.userId === userId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export type VersionedTable = "groups" | "todos";

const VERSIONED_KIND_PREFIX: Record<VersionedTable, string> = { groups: "group.", todos: "todo." };

function targetsRow(operation: PendingOperation, table: VersionedTable, id: string) {
  return operation.kind.startsWith(VERSIONED_KIND_PREFIX[table]) && operation.payload.id === id;
}

/** What a queued change writes, and what has to exist on the server before it. */
export function operationKeys({ kind, payload }: PendingOperation): { writes: string[]; needs: string[] } {
  const [entity, action] = kind.split(".") as [string, string];
  const todos = (ids: unknown) => ((ids as string[] | undefined) ?? []).map((id) => `todo:${id}`);
  if (action === "reorder") {
    const items = (payload.items as Array<{ id: string }> | undefined) ?? [];
    return { writes: items.map((item) => `${entity}:${item.id}`), needs: [] };
  }
  if (entity === "todo") {
    return {
      writes: [`todo:${payload.id as string}`],
      needs: kind === "todo.create" ? [`group:${payload.groupId as string}`] : [],
    };
  }
  if (kind === "connection.merge") {
    return {
      writes: [payload.keptId, payload.mergedId].filter(Boolean).map((id) => `connection:${id as string}`),
      needs: todos([payload.fromTodoId, payload.toTodoId]),
    };
  }
  return {
    writes: [`${entity}:${(payload.id ?? payload.connectionId) as string}`],
    needs: entity === "connection" ? todos(payload.todoIds ?? (payload.todoId ? [payload.todoId] : [])) : [],
  };
}

export async function queueOperation(
  operation: Pick<PendingOperation, "kind" | "payload">,
  // For edits of an existing row: the version the user was looking at.
  target?: { table: VersionedTable; updatedAt?: string }
) {
  const userId = await requireUserId();
  const pending = await readOwnPendingOperations();
  const payload = { ...operation.payload };
  if (target) {
    // After the first queued edit the cached updated_at is this device's clock,
    // not a server version, so later edits share the first one's base. Replay
    // moves it forward as each edit lands (see adoptServerVersions).
    const earlier = pending
      .filter((item) => targetsRow(item, target.table, payload.id as string))
      .at(-1);
    payload.baseUpdatedAt = earlier ? earlier.payload.baseUpdatedAt : target.updatedAt;
  }
  // Replay follows createdAt, so it has to increase even within a millisecond.
  const lastPendingMs = Date.parse(pending.at(-1)?.createdAt ?? "") || 0;
  lastQueuedAtMs = Math.max(Date.now(), lastQueuedAtMs + 1, lastPendingMs + 1);
  const queued: PendingOperation = {
    id: crypto.randomUUID(),
    kind: operation.kind,
    payload,
    createdAt: new Date(lastQueuedAtMs).toISOString(),
    userId,
  };
  await writePendingOperation(queued);
  return queued;
}

/**
 * Records the server's version of rows we just wrote, both in the cache and as
 * the base of edits still queued behind that write. `previous` is the version
 * the write replaced: a queued edit based on something older has a genuine
 * conflict and keeps its base so that it is still detected.
 */
export async function adoptServerVersions(
  table: VersionedTable,
  versions: Map<string, { version: string; previous?: string }>
) {
  if (versions.size === 0) return;
  for (const operation of await readOwnPendingOperations()) {
    const id = operation.payload.id as string;
    const written = versions.get(id);
    if (!written || !targetsRow(operation, table, id)) continue;
    const base = operation.payload.baseUpdatedAt as string | undefined;
    if (base && written.previous && isNewerThan(written.previous, base)) continue;
    await writePendingOperation({
      ...operation,
      payload: { ...operation.payload, baseUpdatedAt: written.version },
    });
  }
  const withVersion = <T extends { id: string; updated_at: string }>(rows: T[]) =>
    rows.map((row) => {
      const written = versions.get(row.id);
      return written ? { ...row, updated_at: written.version } : row;
    });
  await mutateSnapshot((draft) => {
    if (table === "groups") draft.groups = withVersion(draft.groups);
    else draft.todos = withVersion(draft.todos);
  });
}
