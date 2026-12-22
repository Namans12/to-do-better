import { Hono } from "hono";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import fs from "fs";
import path from "path";
import { getDb } from "../db/connection.js";
import { connectionItems, connections, groups, todos } from "../db/schema.js";
import { logActivity } from "../lib/activity.js";
import { dataDir, jsonFilePath } from "../lib/dataDir.js";
import { MAX_CONNECTION_ITEMS, validateBranchItems } from "./connections.js";

type DbOverride = ReturnType<typeof getDb>;

interface TemplateFilePayload {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
  source_group_id: string | null;
  counts: {
    todos: number;
    connections: number;
  };
  snapshot: {
    todos: Array<{
      original_id: string;
      title: string;
      description: string | null;
      high_priority: number;
      recurrence_rule: string | null;
      recurrence_enabled: number;
      next_occurrence_at: string | null;
    }>;
    connections: Array<{
      name: string | null;
      kind: string;
      // Preorder-ordered items with parent linkage preserved so branch trees
      // survive a snapshot/apply round-trip (see docs/typescript-audit note on
      // the template branch-connection bug). Older template files saved before
      // this field existed won't carry it — POST /:id/apply skips connections
      // without a usable `items` array rather than crashing.
      items: Array<{ original_id: string; parent_original_id: string | null }>;
    }>;
  };
}

function templatesDir() {
  return path.join(dataDir(), "templates");
}

function ensureTemplatesDir() {
  const dir = templatesDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function templatePath(id: string) {
  return jsonFilePath(ensureTemplatesDir(), id);
}

function readTemplateFiles() {
  const dir = ensureTemplatesDir();
  const parsed: TemplateFilePayload[] = [];
  for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith(".json"))) {
    const fullPath = path.join(dir, name);
    try {
      const payload = JSON.parse(fs.readFileSync(fullPath, "utf8")) as Partial<TemplateFilePayload>;
      if (
        typeof payload?.id !== "string" ||
        typeof payload?.name !== "string" ||
        typeof payload?.created_at !== "string"
      ) {
        console.warn(`[templates] Skipping malformed template file: ${name}`);
        continue;
      }
      parsed.push(payload as TemplateFilePayload);
    } catch (error) {
      console.warn(
        `[templates] Failed to parse template file: ${name}`,
        error instanceof Error ? error.message : error
      );
    }
  }
  return parsed.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function createTemplatesRouter(dbOverride?: DbOverride) {
  const router = new Hono();

  function db() {
    return dbOverride ?? getDb();
  }

  router.get("/", () => {
    const data = readTemplateFiles().map((template) => ({
      id: template.id,
      name: template.name,
      description: template.description,
      created_at: template.created_at,
      source_group_id: template.source_group_id,
      counts: template.counts,
    }));
    return new Response(JSON.stringify({ data }), {
      headers: { "Content-Type": "application/json" },
    });
  });

  router.post("/", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const sourceGroupId =
      typeof body?.source_group_id === "string" && body.source_group_id.trim()
        ? body.source_group_id
        : null;
    const name =
      typeof body?.name === "string" && body.name.trim()
        ? body.name.trim()
        : null;
    const description =
      typeof body?.description === "string" && body.description.trim()
        ? body.description.trim()
        : null;

    if (!sourceGroupId) {
      return c.json({ error: "source_group_id is required" }, 400);
    }

    const { db: drizzleDb } = db();
    const sourceGroup = drizzleDb
      .select()
      .from(groups)
      .where(and(eq(groups.id, sourceGroupId), isNull(groups.deleted_at)))
      .get();

    if (!sourceGroup) {
      return c.json({ error: "Source group not found" }, 404);
    }

    const activeTodos = drizzleDb
      .select()
      .from(todos)
      .where(and(eq(todos.group_id, sourceGroupId), isNull(todos.deleted_at)))
      .orderBy(asc(todos.position))
      .all();

    if (activeTodos.length === 0) {
      return c.json({ error: "Cannot create a template from an empty group" }, 400);
    }

    const todoIds = activeTodos.map((todo) => todo.id);
    const templateConnections = todoIds.length
      ? drizzleDb
          .select()
          .from(connections)
          .where(
            inArray(
              connections.id,
              drizzleDb
                .select({ connection_id: connectionItems.connection_id })
                .from(connectionItems)
                .where(inArray(connectionItems.todo_id, todoIds))
            )
          )
          .all()
      : [];

    const itemsByConnectionId = new Map<
      string,
      Array<{ todo_id: string; parent_todo_id: string | null }>
    >();
    for (const connection of templateConnections) {
      const rows = drizzleDb
        .select({
          todo_id: connectionItems.todo_id,
          parent_todo_id: connectionItems.parent_todo_id,
          position: connectionItems.position,
        })
        .from(connectionItems)
        .where(eq(connectionItems.connection_id, connection.id))
        .orderBy(asc(connectionItems.position))
        .all()
        .filter((row) => todoIds.includes(row.todo_id));

      if (rows.length < 2) continue;

      // If this group's todos are only part of a branch tree (e.g. the root
      // lives outside this group), the filtered rows may reference a parent
      // that got dropped — validate before saving so we never snapshot a
      // broken tree, rather than discovering it on apply.
      if (connection.kind === "branch") {
        const branchError = validateBranchItems(rows);
        if (branchError) continue;
      }

      itemsByConnectionId.set(
        connection.id,
        rows.map((row) => ({ todo_id: row.todo_id, parent_todo_id: row.parent_todo_id }))
      );
    }

    const createdAt = new Date().toISOString();
    const templateId = crypto.randomUUID();
    const payload: TemplateFilePayload = {
      id: templateId,
      name: name ?? `${sourceGroup.name} Template`,
      description,
      created_at: createdAt,
      source_group_id: sourceGroupId,
      counts: {
        todos: activeTodos.length,
        connections: itemsByConnectionId.size,
      },
      snapshot: {
        todos: activeTodos.map((todo) => ({
          original_id: todo.id,
          title: todo.title,
          description: todo.description,
          high_priority: todo.high_priority,
          recurrence_rule: todo.recurrence_rule,
          recurrence_enabled: todo.recurrence_enabled,
          next_occurrence_at: todo.next_occurrence_at,
        })),
        connections: templateConnections
          .filter((connection) => itemsByConnectionId.has(connection.id))
          .map((connection) => ({
            name: connection.name,
            kind: connection.kind,
            items: itemsByConnectionId.get(connection.id)!.map((item) => ({
              original_id: item.todo_id,
              parent_original_id: item.parent_todo_id,
            })),
          })),
      },
    };

    fs.writeFileSync(templatePath(templateId)!, JSON.stringify(payload, null, 2), "utf8");
    logActivity(drizzleDb, {
      entity_type: "template",
      entity_id: templateId,
      action: "created",
      summary: `Created template "${payload.name}"`,
      payload: payload.counts,
    });

    return c.json({
      data: {
        id: payload.id,
        name: payload.name,
        description: payload.description,
        created_at: payload.created_at,
        source_group_id: payload.source_group_id,
        counts: payload.counts,
      },
    }, 201);
  });

  router.post("/:id/apply", async (c) => {
    const templateId = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const targetGroupId =
      typeof body?.group_id === "string" && body.group_id.trim() ? body.group_id : null;

    if (!targetGroupId) {
      return c.json({ error: "group_id is required" }, 400);
    }

    const fullPath = templatePath(templateId);
    if (!fullPath || !fs.existsSync(fullPath)) {
      return c.json({ error: "Template not found" }, 404);
    }

    const payload = JSON.parse(fs.readFileSync(fullPath, "utf8")) as TemplateFilePayload;
    const { db: drizzleDb, sqlite } = db();

    const group = drizzleDb
      .select()
      .from(groups)
      .where(and(eq(groups.id, targetGroupId), isNull(groups.deleted_at)))
      .get();
    if (!group) {
      return c.json({ error: "Target group not found" }, 404);
    }

    const now = new Date().toISOString();
    const idMap = new Map<string, string>();
    let appliedConnectionCount = 0;

    const transaction = sqlite.transaction(() => {
      const maxPosResult = drizzleDb
        .select({ maxPos: sql<number>`COALESCE(MAX(${todos.position}), -1)` })
        .from(todos)
        .where(and(eq(todos.group_id, targetGroupId), isNull(todos.deleted_at)))
        .get();
      let nextPosition = (maxPosResult?.maxPos ?? -1) + 1;

      for (const todo of payload.snapshot.todos) {
        const nextId = uuidv4();
        idMap.set(todo.original_id, nextId);
        drizzleDb
          .insert(todos)
          .values({
            id: nextId,
            group_id: targetGroupId,
            title: todo.title,
            description: todo.description,
            high_priority: todo.high_priority,
            reminder_at: null,
            recurrence_rule: todo.recurrence_rule,
            recurrence_enabled: todo.recurrence_enabled,
            next_occurrence_at: todo.next_occurrence_at,
            is_completed: 0,
            completed_at: null,
            position: nextPosition,
            deleted_at: null,
            created_at: now,
            updated_at: now,
          })
          .run();
        nextPosition += 1;
      }

      for (const connection of payload.snapshot.connections) {
        const rawItems = Array.isArray(connection.items) ? connection.items : [];
        if (rawItems.length === 0) {
          // Template file predates parent-linkage capture (or is malformed) —
          // skip rather than reconstruct a flat, tree-broken "branch" connection.
          console.warn(
            `[templates] Skipping connection with no usable items on apply (template ${payload.id})`
          );
          continue;
        }

        const remapped = rawItems
          .map((item) => {
            const newTodoId = idMap.get(item.original_id);
            if (!newTodoId) return null;
            return {
              todo_id: newTodoId,
              parent_todo_id: item.parent_original_id ? idMap.get(item.parent_original_id) ?? null : null,
            };
          })
          .filter((item): item is { todo_id: string; parent_todo_id: string | null } => item !== null);

        if (remapped.length < 2 || remapped.length > MAX_CONNECTION_ITEMS) continue;

        const positioned = remapped.map((item, index) => ({ ...item, position: index }));

        if (connection.kind === "branch") {
          const branchError = validateBranchItems(positioned);
          if (branchError) {
            console.warn(`[templates] Skipping branch connection on apply: ${branchError}`);
            continue;
          }
        }

        const connectionId = uuidv4();
        drizzleDb
          .insert(connections)
          .values({
            id: connectionId,
            name: connection.name,
            kind: connection.kind,
            created_at: now,
          })
          .run();
        for (const item of positioned) {
          drizzleDb
            .insert(connectionItems)
            .values({
              id: uuidv4(),
              connection_id: connectionId,
              todo_id: item.todo_id,
              parent_todo_id: item.parent_todo_id,
              position: item.position,
            })
            .run();
        }
        appliedConnectionCount += 1;
      }
    });
    transaction();

    logActivity(drizzleDb, {
      entity_type: "template",
      entity_id: templateId,
      action: "applied",
      summary: `Applied template "${payload.name}" to "${group.name}"`,
      payload: {
        group_id: targetGroupId,
        todos: payload.snapshot.todos.length,
        connections: appliedConnectionCount,
      },
    });

    return c.json({
      data: {
        group_id: targetGroupId,
        template_id: templateId,
        created_todo_count: payload.snapshot.todos.length,
        created_connection_count: appliedConnectionCount,
      },
    });
  });

  router.delete("/:id", (c) => {
    const templateId = c.req.param("id");
    const fullPath = templatePath(templateId);
    if (!fullPath || !fs.existsSync(fullPath)) {
      return c.json({ error: "Template not found" }, 404);
    }
    const payload = JSON.parse(fs.readFileSync(fullPath, "utf8")) as TemplateFilePayload;
    fs.unlinkSync(fullPath);
    const { db: drizzleDb } = db();
    logActivity(drizzleDb, {
      entity_type: "template",
      entity_id: templateId,
      action: "deleted",
      summary: `Deleted template "${payload.name}"`,
    });
    return c.json({ data: { message: "Template deleted successfully" } });
  });

  return router;
}
