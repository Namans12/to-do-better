/** The shape of the rows on the server, and how to read them in bulk. */
import type { ActivityLog, ConnectionKind, Group, Todo } from "../types";
import { supabase } from "./supabase";
import { isMissingColumnOrRelationError } from "./syncErrors";

export type GroupRow = Group & {
  user_id: string;
  deleted_at: string | null;
};

export type TodoRow = Todo & {
  user_id: string;
};

export type ConnectionRow = {
  id: string;
  user_id: string;
  name: string | null;
  kind: ConnectionKind;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

export type ConnectionItemRow = {
  id: string;
  connection_id: string;
  todo_id: string;
  parent_todo_id: string | null;
  position: number;
  created_at: string;
};

export type ActivityRow = {
  id: string;
  user_id: string;
  entity_type: string;
  entity_id: string;
  action: string;
  summary: string;
  payload_json: string | null;
  created_at: string;
};

const REMOTE_PAGE_SIZE = 1000;
const REMOTE_ID_CHUNK_SIZE = 100;
const CONNECTION_ITEM_SELECT_FULL = "id,connection_id,todo_id,parent_todo_id,position,created_at";
const CONNECTION_ITEM_SELECT_LEGACY = "id,connection_id,todo_id,position";

export function chunk<T>(items: T[], size = REMOTE_ID_CHUNK_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

/** Reads every page of a query; the server caps how many rows one request returns. */
export async function fetchAllRows<T extends { id: string }>(
  fetchPage: (
    from: number,
    to: number
  ) => PromiseLike<{ data: unknown; error: unknown; count: number | null }>
): Promise<T[]> {
  const rows = new Map<string, T>();
  let offset = 0;
  for (;;) {
    const { data, error, count } = await fetchPage(offset, offset + REMOTE_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data ?? []) as T[];
    for (const row of page) rows.set(row.id, row);
    offset += page.length;
    if (page.length === 0 || offset >= (count ?? 0)) return [...rows.values()];
  }
}

function normalizeConnectionItemRows(rows: Array<Record<string, unknown>> | null | undefined): ConnectionItemRow[] {
  return (rows ?? []).map((row) => ({
    id: String(row.id ?? ""),
    connection_id: String(row.connection_id ?? ""),
    todo_id: String(row.todo_id ?? ""),
    parent_todo_id: typeof row.parent_todo_id === "string" ? row.parent_todo_id : null,
    position: typeof row.position === "number" ? row.position : Number(row.position ?? 0),
    created_at: typeof row.created_at === "string" ? row.created_at : "",
  }));
}

function isLegacyCompatibleConnectionItemRows(rows: ConnectionItemRow[]) {
  const rootTodoId = rows.find((row) => row.position === 0)?.todo_id ?? rows[0]?.todo_id ?? null;
  return rows.every((row) => row.parent_todo_id == null || row.parent_todo_id === rootTodoId);
}

async function fetchConnectionItemsRows(apply: (query: any) => any) {
  if (!supabase) throw new Error("Supabase sync is not configured.");
  let result = await apply(supabase.from("connection_items").select(CONNECTION_ITEM_SELECT_FULL));
  if (result.error && isMissingColumnOrRelationError(result.error)) {
    result = await apply(supabase.from("connection_items").select(CONNECTION_ITEM_SELECT_LEGACY));
  }
  if (result.error) throw result.error;
  return normalizeConnectionItemRows(result.data as Array<Record<string, unknown>> | null);
}

export async function fetchConnectionItemsForConnection(connectionId: string) {
  const rows = await fetchConnectionItemsRows((query) =>
    query.eq("connection_id", connectionId).order("position", { ascending: true })
  );
  return rows;
}

export async function fetchConnectionItemsForConnections(connectionIds: string[]) {
  const pages = await Promise.all(
    chunk(connectionIds).map((ids) =>
      fetchConnectionItemsRows((query) =>
        query.in("connection_id", ids).order("position", { ascending: true })
      )
    )
  );
  return pages.flat();
}

export async function insertConnectionItemRows(rows: ConnectionItemRow[]) {
  if (!supabase || rows.length === 0) return;
  let error = (await supabase.from("connection_items").insert(rows)).error;
  if (!error) return;
  if (!isMissingColumnOrRelationError(error)) throw error;

  const withoutCreatedAt = rows.map(({ created_at: _createdAt, ...row }) => row);
  error = (await supabase.from("connection_items").insert(withoutCreatedAt)).error;
  if (!error) return;
  if (!isMissingColumnOrRelationError(error)) throw error;

  if (!isLegacyCompatibleConnectionItemRows(rows)) {
    throw new Error(
      "Your Supabase connection_items table is missing parent_todo_id. Apply the latest schema before using nested branch connections."
    );
  }

  const withoutBranchParentAndCreatedAt = rows.map(
    ({ parent_todo_id: _parentTodoId, created_at: _createdAt, ...row }) => row
  );
  error = (await supabase.from("connection_items").insert(withoutBranchParentAndCreatedAt)).error;
  if (error) throw error;
}

export function nowIso() {
  return new Date().toISOString();
}

function parsePayload(payload_json: string | null) {
  if (!payload_json) return null;
  try {
    return JSON.parse(payload_json);
  } catch {
    return null;
  }
}

export function normalizeActivity(row: ActivityRow): ActivityLog {
  return {
    id: row.id,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    action: row.action,
    summary: row.summary,
    payload_json: row.payload_json,
    payload: parsePayload(row.payload_json),
    created_at: row.created_at,
  };
}
