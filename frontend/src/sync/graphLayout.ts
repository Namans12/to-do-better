import { supabase } from "./supabase";
import { isSupabaseSyncEnabled } from "./config";

export interface NodePosition {
  x: number;
  y: number;
}

export type GraphPositions = Record<string, NodePosition>;

export interface RemoteGraphLayout {
  positions: GraphPositions;
  updatedAt: string;
}

const positionsKey = (groupId: string) => `graph-positions-${groupId}`;
const updatedKey = (groupId: string) => `graph-layout-updated-${groupId}`;

/** Read the locally-cached node positions for a group (instant, offline-safe). */
export function readLocalGraphPositions(groupId: string): GraphPositions | null {
  try {
    const raw = localStorage.getItem(positionsKey(groupId));
    return raw ? (JSON.parse(raw) as GraphPositions) : null;
  } catch {
    return null;
  }
}

/** Timestamp of the last local layout change — used for last-write-wins. */
export function readLocalLayoutUpdatedAt(groupId: string): string | null {
  return localStorage.getItem(updatedKey(groupId));
}

export function writeLocalLayoutUpdatedAt(groupId: string, updatedAt: string) {
  localStorage.setItem(updatedKey(groupId), updatedAt);
}

/**
 * Fetch the cross-device node layout for a group. Best-effort: returns null
 * when sync is disabled, no row exists, or the network is unavailable, in
 * which case the caller keeps using its local layout.
 */
export async function fetchRemoteGraphPositions(
  groupId: string
): Promise<RemoteGraphLayout | null> {
  if (!isSupabaseSyncEnabled || !supabase || !groupId) return null;
  try {
    const { data, error } = await supabase
      .from("graph_layouts")
      .select("positions, updated_at")
      .eq("group_id", groupId)
      .maybeSingle();
    if (error) throw error;
    if (!data || !data.positions) return null;
    return {
      positions: data.positions as GraphPositions,
      updatedAt: (data.updated_at as string) ?? "",
    };
  } catch {
    return null;
  }
}

/**
 * Persist the node layout for a group across devices. Best-effort and
 * fire-and-forget: the local copy remains the working source of truth, so a
 * failed push (offline / transient) is simply retried on the next change.
 */
export async function pushRemoteGraphPositions(
  groupId: string,
  positions: GraphPositions,
  updatedAt: string
): Promise<void> {
  if (!isSupabaseSyncEnabled || !supabase || !groupId) return;
  try {
    // getSession() is read from local storage (no network round-trip).
    const { data } = await supabase.auth.getSession();
    const userId = data.session?.user.id;
    if (!userId) return;
    await supabase.from("graph_layouts").upsert(
      {
        user_id: userId,
        group_id: groupId,
        positions,
        updated_at: updatedAt,
      },
      { onConflict: "user_id,group_id" }
    );
  } catch {
    // Swallow: layout sync is cosmetic and must never block interaction.
  }
}
