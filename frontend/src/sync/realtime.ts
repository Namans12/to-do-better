/** Listens for changes made elsewhere. */
import type { RealtimeChannel } from "@supabase/supabase-js";
import type { ActivityLog } from "../types";
import { supabase } from "./supabase";
import { type ActivityRow, normalizeActivity } from "./rows";
import { activeSession, getSnapshot, mutateSnapshot, refreshRemoteSnapshot } from "./snapshotStore";
import { flushPendingOperations } from "./pendingQueue";

let realtimeChannel: RealtimeChannel | null = null;
const REALTIME_REFRESH_DEBOUNCE_MS = 180;

type RemoteChange = {
  table: string;
  eventType: string;
  new: Record<string, unknown>;
  errors: string[] | null;
};

/**
 * The server also announces the changes this device made itself. Those are here
 * already, so they are no reason to download everything again. Returns false when
 * any of the changes is news.
 */
async function absorbKnownChanges(changes: RemoteChange[]) {
  const snapshot = await getSnapshot();
  const activity: ActivityLog[] = [];
  for (const { table, eventType, new: row, errors } of changes) {
    if (eventType === "DELETE" || errors?.length) return false;
    if (table === "activity_logs") {
      if (!snapshot.activity.some((entry) => entry.id === row.id)) {
        activity.push(normalizeActivity(row as ActivityRow));
      }
      continue;
    }
    if (table !== "groups" && table !== "todos") return false;
    const local = snapshot[table].find((item) => item.id === row.id);
    // The same moment is written differently here and on the server.
    if (!local || Date.parse(local.updated_at) !== Date.parse(row.updated_at as string)) return false;
  }
  if (activity.length > 0) {
    await mutateSnapshot((draft) => {
      draft.activity = [...activity, ...draft.activity]
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
        .slice(0, 200);
    });
  }
  return true;
}

export function subscribeToRealtime(onInvalidate: () => void) {
  if (!supabase || !activeSession) return () => {};
  let realtimeRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let realtimeRefreshPromise: Promise<void> | null = null;
  // Also collects what arrives while a refresh is already running, which then
  // gets another look afterwards: that refresh may have missed it.
  let changes: RemoteChange[] = [];

  const runRealtimeRefresh = () => {
    if (realtimeRefreshPromise) return;
    const seen = changes;
    changes = [];
    realtimeRefreshPromise = (async () => {
      if (!(await absorbKnownChanges(seen))) await refreshRemoteSnapshot();
      onInvalidate();
    })()
      .catch((error) => console.warn("Live sync refresh failed; keeping the cached data.", error))
      .finally(() => {
      realtimeRefreshPromise = null;
      if (changes.length > 0) runRealtimeRefresh();
    });
  };

  const onChange = (change: RemoteChange) => {
    changes.push(change);
    if (realtimeRefreshPromise || realtimeRefreshTimer) return;
    realtimeRefreshTimer = setTimeout(() => {
      realtimeRefreshTimer = null;
      runRealtimeRefresh();
    }, REALTIME_REFRESH_DEBOUNCE_MS);
  };

  realtimeChannel?.unsubscribe();
  realtimeChannel = supabase.channel(`nodes-sync-${activeSession.user.id}`);
  for (const table of ["groups", "todos", "connections", "connection_items", "activity_logs"]) {
    realtimeChannel.on("postgres_changes", { event: "*", schema: "public", table }, onChange);
  }
  realtimeChannel.subscribe();

  const onOnline = () => {
    void (async () => {
      await flushPendingOperations();
      await refreshRemoteSnapshot();
      onInvalidate();
    })().catch((error) => console.warn("Live sync could not refresh after reconnecting.", error));
  };
  window.addEventListener("online", onOnline);

  return () => {
    realtimeChannel?.unsubscribe();
    realtimeChannel = null;
    if (realtimeRefreshTimer) {
      clearTimeout(realtimeRefreshTimer);
      realtimeRefreshTimer = null;
    }
    window.removeEventListener("online", onOnline);
  };
}
