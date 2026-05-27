import { Hono } from "hono";
import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "../db/connection.js";
import { graphLayouts, groups } from "../db/schema.js";

type DbOverride = ReturnType<typeof getDb>;

function parsePositions(value: string) {
  try {
    const parsed = JSON.parse(value) as Record<string, { x: unknown; y: unknown }>;
    const normalized: Record<string, { x: number; y: number }> = {};
    for (const [todoId, point] of Object.entries(parsed ?? {})) {
      if (!point || typeof point !== "object") continue;
      const x = typeof point.x === "number" ? point.x : Number(point.x);
      const y = typeof point.y === "number" ? point.y : Number(point.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      normalized[todoId] = { x, y };
    }
    return normalized;
  } catch {
    return {};
  }
}

function isValidPositions(input: unknown): input is Record<string, { x: number; y: number }> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  return Object.values(input).every((point) => {
    if (!point || typeof point !== "object") return false;
    const candidate = point as { x?: unknown; y?: unknown };
    return typeof candidate.x === "number" && Number.isFinite(candidate.x)
      && typeof candidate.y === "number" && Number.isFinite(candidate.y);
  });
}

export function createGraphLayoutsRouter(dbOverride?: DbOverride) {
  const router = new Hono();

  function db() {
    return dbOverride ?? getDb();
  }

  router.get("/:groupId", (c) => {
    const groupId = c.req.param("groupId");
    const { db: drizzleDb } = db();
    const group = drizzleDb
      .select({ id: groups.id })
      .from(groups)
      .where(and(eq(groups.id, groupId), isNull(groups.deleted_at)))
      .get();

    if (!group) {
      return c.json({ error: "Group not found" }, 404);
    }

    const layout = drizzleDb
      .select()
      .from(graphLayouts)
      .where(eq(graphLayouts.group_id, groupId))
      .get();

    if (!layout) {
      return c.json({ data: null });
    }

    return c.json({
      data: {
        group_id: layout.group_id,
        positions: parsePositions(layout.positions_json),
        updated_at: layout.updated_at,
      },
    });
  });

  router.put("/:groupId", async (c) => {
    const groupId = c.req.param("groupId");
    const body = await c.req.json().catch(() => null);
    if (!isValidPositions(body?.positions)) {
      return c.json({ error: "positions must be an object of { x, y } coordinates" }, 400);
    }

    const { db: drizzleDb } = db();
    const group = drizzleDb
      .select({ id: groups.id })
      .from(groups)
      .where(and(eq(groups.id, groupId), isNull(groups.deleted_at)))
      .get();

    if (!group) {
      return c.json({ error: "Group not found" }, 404);
    }

    const updatedAt = new Date().toISOString();
    const positionsJson = JSON.stringify(body.positions);
    const existing = drizzleDb
      .select()
      .from(graphLayouts)
      .where(eq(graphLayouts.group_id, groupId))
      .get();

    if (existing) {
      drizzleDb
        .update(graphLayouts)
        .set({ positions_json: positionsJson, updated_at: updatedAt })
        .where(eq(graphLayouts.group_id, groupId))
        .run();
    } else {
      drizzleDb
        .insert(graphLayouts)
        .values({
          group_id: groupId,
          positions_json: positionsJson,
          updated_at: updatedAt,
        })
        .run();
    }

    return c.json({
      data: {
        group_id: groupId,
        positions: body.positions,
        updated_at: updatedAt,
      },
    });
  });

  return router;
}
