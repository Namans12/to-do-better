import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { isSupabaseSyncEnabled } from "../../sync/config";
import {
  fetchRemoteGraphPositions,
  pushRemoteGraphPositions,
  readLocalGraphPositions,
  readLocalLayoutUpdatedAt,
} from "../../sync/graphLayout";
import { samePositions, type NodePosition, type Positions } from "./geometry";

/** Saves the arrangement of a group's cards on this device and, when synced, across devices. */
export function useGraphLayoutSync(
  groupId: string | null,
  setPositions: Dispatch<SetStateAction<Positions>>
) {
  // Cross-device layout push: kept entirely OFF the drag hot-path. Local
  // localStorage stays the instant source of truth; the remote upsert is
  // separately debounced (longer) and fire-and-forget.
  const remotePushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRemotePosRef = useRef<Record<string, NodePosition> | null>(null);

  const flushRemotePush = useCallback(() => {
    if (!groupId || !isSupabaseSyncEnabled) return;
    const pending = latestRemotePosRef.current;
    if (!pending) return;
    latestRemotePosRef.current = null;
    const ts = new Date().toISOString();
    localStorage.setItem(`graph-layout-updated-${groupId}`, ts);
    void pushRemoteGraphPositions(groupId, pending, ts);
  }, [groupId]);

  const scheduleRemotePush = useCallback(
    (pos: Record<string, NodePosition>) => {
      if (!groupId || !isSupabaseSyncEnabled) return;
      latestRemotePosRef.current = pos;
      if (remotePushTimerRef.current) clearTimeout(remotePushTimerRef.current);
      remotePushTimerRef.current = setTimeout(() => {
        remotePushTimerRef.current = null;
        flushRemotePush();
      }, 1500);
    },
    [groupId, flushRemotePush]
  );

  const savePositions = useCallback(
    (pos: Record<string, NodePosition>) => {
      if (!groupId) return;
      // Write the local cache SYNCHRONOUSLY. Effects that re-read this key
      // (layout-mode change, canvas resize, height realign) must never observe
      // a stale position, or they would revert a just-completed drag. These
      // calls are occasional (drag end / realign), not per-frame, so the write
      // is cheap. Only the cross-device push is debounced.
      localStorage.setItem(`graph-positions-${groupId}`, JSON.stringify(pos));
      scheduleRemotePush(pos);
    },
    [groupId, scheduleRemotePush]
  );
  useEffect(() => {
    return () => {
      // Flush any pending cross-device push when unmounting or switching groups
      // so the last layout isn't lost.
      if (remotePushTimerRef.current) {
        clearTimeout(remotePushTimerRef.current);
        remotePushTimerRef.current = null;
      }
      flushRemotePush();
    };
  }, [groupId, flushRemotePush]);

  // One-time per group: pull the cross-device layout. Last-write-wins by
  // timestamp so the newest arrangement follows the user; if the local copy is
  // newer (e.g. arranged offline), push it instead. Lazy — only runs when the
  // graph is open, never as part of app startup or the main sync snapshot.
  const remoteHydratedGroupsRef = useRef<Set<string>>(new Set());
  // Set once the user starts dragging a node after (re)opening a group. If the
  // async remote layout fetch resolves AFTER that, we must NOT overwrite the
  // user's in-progress arrangement — their drag is now the freshest state and
  // already schedules its own push. This prevents the "first move snaps back
  // after reload" race.
  const userMovedSinceLoadRef = useRef(false);
  useEffect(() => {
    userMovedSinceLoadRef.current = false;
    if (!groupId || !isSupabaseSyncEnabled) return;
    if (remoteHydratedGroupsRef.current.has(groupId)) return;
    let cancelled = false;
    (async () => {
      const remote = await fetchRemoteGraphPositions(groupId);
      if (cancelled) return;
      remoteHydratedGroupsRef.current.add(groupId);
      if (!remote) return;
      if (userMovedSinceLoadRef.current) return;
      const localUpdated = readLocalLayoutUpdatedAt(groupId);
      const remoteNewer = !localUpdated || remote.updatedAt > localUpdated;
      const hasRemotePositions = Object.keys(remote.positions).length > 0;
      if (remoteNewer && hasRemotePositions) {
        localStorage.setItem(`graph-positions-${groupId}`, JSON.stringify(remote.positions));
        if (remote.updatedAt) {
          localStorage.setItem(`graph-layout-updated-${groupId}`, remote.updatedAt);
        }
        setPositions((prev) => {
          const merged = { ...prev, ...remote.positions };
          return samePositions(prev, merged) ? prev : merged;
        });
      } else if (localUpdated && (!remote.updatedAt || localUpdated > remote.updatedAt)) {
        const localPositions = readLocalGraphPositions(groupId);
        if (localPositions) {
          void pushRemoteGraphPositions(groupId, localPositions, localUpdated);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [groupId]);

  return { savePositions, scheduleRemotePush, userMovedSinceLoadRef };
}
