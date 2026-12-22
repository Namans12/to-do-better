import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import type { Session } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { server, serverNow } from "./fakeSupabase";

vi.mock("../supabase", async () => ({ supabase: (await import("./fakeSupabase")).supabase }));

type Repository = typeof import("../repository");
type Idb = typeof import("../idb");
let repo: Repository;
let idb: Idb;

const NETWORK_ERROR = { message: "TypeError: Failed to fetch" };
const session = (id: string) => ({ user: { id } }) as unknown as Session;
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const setOnline = (onLine: boolean) => vi.stubGlobal("navigator", { onLine });
const row = (table: string, id: string) => server.tables[table]!.find((item) => item.id === id);

/** What the app does on reload, tab refocus and sign-in. */
const reload = (user = "A") => {
  server.authUser = user;
  return repo.primeSyncState(session(user));
};

async function setup() {
  await reload();
  const group = await repo.syncedGroupsApi.create("Work");
  const todo = await repo.syncedTodosApi.create(group.id, "Existing", "v0");
  await reload();
  return { group, todo };
}

async function offline(actions: () => Promise<void>) {
  setOnline(false);
  await actions();
  await tick();
  setOnline(true);
}

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  server.reset();
  vi.stubGlobal("indexedDB", new IDBFactory());
  setOnline(true);
  vi.resetModules();
  repo = await import("../repository");
  idb = await import("../idb");
});

describe("offline replay", () => {
  it("keeps a completion made on a task that was also created offline", async () => {
    const { group } = await setup();
    let id = "";
    await offline(async () => {
      id = (await repo.syncedTodosApi.create(group.id, "Made offline")).id;
      await tick();
      await repo.syncedTodosApi.toggleComplete(id);
    });
    await reload();
    expect(row("todos", id)).toMatchObject({ title: "Made offline", is_completed: 1 });
    expect(await idb.readPendingOperations()).toHaveLength(0);
  });

  it("applies every offline edit of the same task, in order", async () => {
    const { todo } = await setup();
    await offline(async () => {
      for (const description of ["edit 1", "edit 2", "edit 3"]) {
        await repo.syncedTodosApi.update(todo.id, { description });
        await tick();
      }
    });
    await reload();
    expect(row("todos", todo.id)?.description).toBe("edit 3");
  });

  it("keeps an offline edit made straight after an online one", async () => {
    const { todo } = await setup();
    await repo.syncedTodosApi.update(todo.id, { description: "online" });
    await offline(async () => {
      await repo.syncedTodosApi.update(todo.id, { description: "offline" });
    });
    await reload();
    expect(row("todos", todo.id)?.description).toBe("offline");
  });

  it("still lets a newer edit from another device win, and records it", async () => {
    const { todo } = await setup();
    await offline(async () => {
      await repo.syncedTodosApi.update(todo.id, { description: "mine 1" });
      await tick();
      await repo.syncedTodosApi.update(todo.id, { description: "mine 2" });
    });
    Object.assign(row("todos", todo.id)!, { description: "theirs", updated_at: serverNow() });
    await reload();
    expect(row("todos", todo.id)?.description).toBe("theirs");
    const snapshot = await repo.readSyncedSnapshot();
    expect(snapshot.todos.find((item) => item.id === todo.id)?.description).toBe("theirs");
    expect(snapshot.activity.some((entry) => entry.action === "conflict_skipped")).toBe(true);
  });

  it("syncs an offline-created task on the reconnect event without a reload", async () => {
    const { group } = await setup();
    let id = "";
    await offline(async () => {
      id = (await repo.syncedTodosApi.create(group.id, "Made offline")).id;
    });
    await repo.flushPendingOperations();
    expect(row("todos", id)).toBeDefined();
  });

  it("does not let one rejected change hold up unrelated ones", async () => {
    const { group } = await setup();
    let good = "";
    await offline(async () => {
      await repo.syncedTodosApi.create(group.id, "Taken");
      await tick();
      good = (await repo.syncedTodosApi.create(group.id, "Good")).id;
    });
    server.tables.todos!.push({
      id: "other-device", user_id: "A", group_id: group.id, title: "Taken",
      created_at: serverNow(), updated_at: serverNow(), deleted_at: null,
    });
    await reload();
    expect(row("todos", good)).toBeDefined();
  });

  it("never discards changes because the network is down", async () => {
    const { group } = await setup();
    let id = "";
    await offline(async () => {
      id = (await repo.syncedTodosApi.create(group.id, "Patient")).id;
    });
    server.fail = () => NETWORK_ERROR;
    for (let attempt = 0; attempt < 8; attempt += 1) await repo.flushPendingOperations();
    expect(await idb.readPendingOperations()).toHaveLength(1);
    server.fail = null;
    await reload();
    expect(row("todos", id)).toBeDefined();
  });

  it("keeps unsynced changes visible when a refresh happens before they sync", async () => {
    const { group } = await setup();
    let id = "";
    await offline(async () => {
      id = (await repo.syncedTodosApi.create(group.id, "Still here")).id;
    });
    server.fail = (table, op) => (table === "todos" && op === "insert" ? NETWORK_ERROR : null);
    await reload();
    expect((await repo.readSyncedSnapshot()).todos.map((item) => item.id)).toContain(id);
  });

  it("queues instead of failing when the request dies while the browser says online", async () => {
    const { todo } = await setup();
    server.fail = () => NETWORK_ERROR;
    await repo.syncedTodosApi.toggleComplete(todo.id);
    expect(await idb.readPendingOperations()).toHaveLength(1);
    server.fail = null;
    await reload();
    expect(row("todos", todo.id)?.is_completed).toBe(1);
  });
});

describe("requests per change", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 260));
  const listen = () => {
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const onInvalidate = vi.fn();
    repo.subscribeToRealtime(onInvalidate);
    server.log = [];
    return onInvalidate;
  };

  it("creates and edits without downloading everything again", async () => {
    const { group } = await setup();
    listen();
    const todo = await repo.syncedTodosApi.create(group.id, "New");
    await repo.syncedGroupsApi.create("Home");
    await settle();
    expect(server.log).toEqual([
      "insert todos",
      "insert activity_logs",
      "insert groups",
      "insert activity_logs",
    ]);
    await repo.syncedTodosApi.update(todo.id, { description: "edited" });
    await settle();
    expect(server.log.filter((entry) => entry === "select groups")).toEqual([]);

    const { activity } = await repo.readSyncedSnapshot();
    expect(activity.slice(0, 3).map((entry) => entry.action)).toEqual(["updated", "created", "created"]);
    expect(new Set(activity.map((entry) => entry.id)).size).toBe(activity.length);
  });

  it("still picks up what another device does, also right after an own change", async () => {
    const { group, todo } = await setup();
    const onInvalidate = listen();
    await repo.syncedTodosApi.create(group.id, "Mine");
    Object.assign(row("todos", todo.id)!, { description: "theirs", updated_at: serverNow() });
    server.announce("todos", "UPDATE", row("todos", todo.id)!);
    await settle();
    expect(onInvalidate).toHaveBeenCalled();
    const { todos } = await repo.readSyncedSnapshot();
    expect(todos.find((item) => item.id === todo.id)?.description).toBe("theirs");
    expect(todos.some((item) => item.title === "Mine")).toBe(true);
  });

  it("does not miss a change that arrives while it is downloading", async () => {
    const { todo } = await setup();
    listen();
    const change = (description: string) => {
      Object.assign(row("todos", todo.id)!, { description, updated_at: serverNow() });
      server.announce("todos", "UPDATE", row("todos", todo.id)!);
    };
    let late = true;
    server.onRequest = (table) => {
      if (table !== "activity_logs" || !late) return;
      late = false;
      change("second");
    };
    change("first");
    await settle();
    const { todos } = await repo.readSyncedSnapshot();
    expect(todos.find((item) => item.id === todo.id)?.description).toBe("second");
  });

  it("explains a title or name that another device took in the meantime", async () => {
    const { group, todo } = await setup();
    server.tables.todos!.push({ ...row("todos", todo.id)!, id: "other", title: "Taken" });
    server.tables.groups!.push({ ...row("groups", group.id)!, id: "other", name: "Taken" });
    await expect(repo.syncedTodosApi.create(group.id, "taken")).rejects.toThrow(/already exists in this group/);
    await expect(repo.syncedGroupsApi.create("taken")).rejects.toThrow(/name already exists/);
  });

  it("saves only the connection items that moved", async () => {
    const { group } = await setup();
    const ids: string[] = [];
    for (const title of ["A", "B", "C", "D"]) ids.push((await repo.syncedTodosApi.create(group.id, title)).id);
    const connection = await repo.syncedConnectionsApi.create(ids, "Steps", "sequence");
    server.log = [];
    const order = [ids[1]!, ids[0]!, ids[2]!, ids[3]!];
    await repo.syncedConnectionsApi.reorderItems(connection.id, order);
    expect(server.log.filter((entry) => entry === "update connection_items")).toHaveLength(2);
    const positions = server.tables
      .connection_items!.filter((item) => item.connection_id === connection.id)
      .sort((a, b) => (a.position as number) - (b.position as number));
    expect(positions.map((item) => item.todo_id)).toEqual(order);
  });
});

describe("offline replay on unreliable networks", () => {
  const once = (table: string, op: string) => {
    let armed = true;
    return (t: string, o: string) => armed && t === table && o === op && !(armed = false);
  };

  it("does not create a task twice when the server's answer gets lost", async () => {
    const { group } = await setup();
    server.loseResponse = once("todos", "insert");
    const todo = await repo.syncedTodosApi.create(group.id, "Only once");
    await reload();
    expect(server.tables.todos!.filter((item) => item.title === "Only once")).toHaveLength(1);
    expect(row("todos", todo.id)).toBeDefined();
    expect(await idb.readPendingOperations()).toHaveLength(0);
  });

  it("does not undo a completion when the server's answer gets lost", async () => {
    const { todo } = await setup();
    server.loseResponse = once("todos", "update");
    await repo.syncedTodosApi.toggleComplete(todo.id);
    await reload();
    expect(row("todos", todo.id)?.is_completed).toBe(1);
  });

  it("keeps later edits when the answer to an earlier replay gets lost", async () => {
    const { todo } = await setup();
    await offline(async () => {
      await repo.syncedTodosApi.update(todo.id, { description: "edit 1" });
      await repo.syncedTodosApi.update(todo.id, { description: "edit 2" });
    });
    server.loseResponse = once("todos", "update");
    await repo.flushPendingOperations();
    await reload();
    expect(row("todos", todo.id)?.description).toBe("edit 2");
  });

  it("finishes a connection whose items were never saved", async () => {
    const { group, todo } = await setup();
    const other = await repo.syncedTodosApi.create(group.id, "Second");
    const fail = once("connection_items", "insert");
    server.fail = (table, op) => (fail(table, op) ? NETWORK_ERROR : null);
    const { id } = await repo.syncedConnectionsApi.create([todo.id, other.id]);
    await reload();
    expect(server.tables.connection_items!.filter((item) => item.connection_id === id)).toHaveLength(2);
  });

  it.each([-3_600_000, 3_600_000])("works when the device clock is off by %i ms", async (skew) => {
    const { todo } = await setup();
    const realNow = Date.now;
    class SkewedDate extends Date {
      constructor(...args: unknown[]) {
        super(...((args.length ? args : [realNow() + skew]) as [number]));
      }
      static now() { return realNow() + skew; }
    }
    const RealDate = Date;
    await offline(async () => {
      vi.stubGlobal("Date", SkewedDate);
      await repo.syncedTodosApi.update(todo.id, { description: "mine 1" });
      await repo.syncedTodosApi.update(todo.id, { description: "mine 2" });
      vi.stubGlobal("Date", RealDate);
    });
    await reload();
    expect(row("todos", todo.id)?.description).toBe("mine 2");

    await offline(async () => {
      vi.stubGlobal("Date", SkewedDate);
      await repo.syncedTodosApi.update(todo.id, { description: "mine 3" });
      await repo.syncedTodosApi.update(todo.id, { description: "mine 4" });
      vi.stubGlobal("Date", RealDate);
    });
    Object.assign(row("todos", todo.id)!, { description: "theirs", updated_at: serverNow() });
    await reload();
    expect(row("todos", todo.id)?.description).toBe("theirs");
  });

  it("applies an edit made while the queue is still being sent", async () => {
    const { group } = await setup();
    let id = "";
    await offline(async () => {
      id = (await repo.syncedTodosApi.create(group.id, "Made offline")).id;
    });
    const flushing = repo.flushPendingOperations();
    await repo.syncedTodosApi.update(id, { description: "right after reconnecting" });
    await flushing;
    await vi.waitFor(async () => expect(await idb.readPendingOperations()).toHaveLength(0));
    expect(row("todos", id)?.description).toBe("right after reconnecting");
  });

  it("keeps an edit that follows an offline reorder", async () => {
    const { group, todo } = await setup();
    const other = await repo.syncedTodosApi.create(group.id, "Second");
    await offline(async () => {
      await repo.syncedTodosApi.reorder([{ id: other.id, position: 0 }, { id: todo.id, position: 1 }]);
      await repo.syncedTodosApi.update(todo.id, { description: "after reorder" });
    });
    await reload();
    expect(row("todos", todo.id)).toMatchObject({ position: 1, description: "after reorder" });
  });

  it("completes dependency steps in order offline and replays them", async () => {
    const { group, todo } = await setup();
    const second = await repo.syncedTodosApi.create(group.id, "Second");
    await repo.syncedConnectionsApi.create([todo.id, second.id], undefined, "dependency");
    await offline(async () => {
      await expect(repo.syncedTodosApi.toggleComplete(second.id)).rejects.toThrow(/blocked/);
      await repo.syncedTodosApi.toggleComplete(todo.id);
      await repo.syncedTodosApi.toggleComplete(second.id);
    });
    await reload();
    expect([row("todos", todo.id)?.is_completed, row("todos", second.id)?.is_completed]).toEqual([1, 1]);
  });

  it("gives up on a change the server keeps rejecting, and records what it was", async () => {
    const { group } = await setup();
    await offline(async () => {
      await repo.syncedTodosApi.create(group.id, "Taken");
    });
    server.tables.todos!.push({
      id: "other-device", user_id: "A", group_id: group.id, title: "Taken",
      created_at: serverNow(), updated_at: serverNow(), deleted_at: null,
    });
    for (let attempt = 0; attempt < 10; attempt += 1) await repo.flushPendingOperations();
    expect(await idb.readPendingOperations()).toHaveLength(1);

    const start = Date.now();
    const clock = vi.spyOn(Date, "now");
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      clock.mockReturnValue(start + attempt * 120_000);
      await repo.flushPendingOperations();
    }
    clock.mockRestore();
    expect(await idb.readPendingOperations()).toHaveLength(0);
    const dropped = (await repo.readSyncedSnapshot()).activity.find((entry) => entry.action === "operation_dropped");
    expect(dropped?.payload_json).toContain("Taken");
  });
});

describe("expired login", () => {
  // The server answers requests without a valid login with "no rows", not an error.
  it("keeps queued edits and cached tasks until the login works again", async () => {
    const { todo } = await setup();
    await offline(async () => {
      await repo.syncedTodosApi.update(todo.id, { description: "do not lose me" });
    });
    server.authUser = null;
    await repo.flushPendingOperations();
    await repo.primeSyncState(session("A"));
    expect(await idb.readPendingOperations()).toHaveLength(1);
    expect((await repo.readSyncedSnapshot()).todos).toHaveLength(1);
    await reload();
    expect(row("todos", todo.id)?.description).toBe("do not lose me");
  });

  it("keeps them when the login expires halfway through a request", async () => {
    const { todo } = await setup();
    await offline(async () => {
      await repo.syncedTodosApi.update(todo.id, { description: "do not lose me" });
    });
    server.onRequest = (table) => { if (table === "todos") server.authUser = null; };
    await repo.flushPendingOperations();
    server.authUser = "A";
    await repo.primeSyncState(session("A")).catch(() => undefined);
    server.onRequest = null;
    expect(await idb.readPendingOperations()).toHaveLength(1);
    expect((await repo.readSyncedSnapshot()).todos).toHaveLength(1);
  });
});

describe("account isolation", () => {
  it("clears cached tasks on sign-out", async () => {
    await setup();
    await repo.primeSyncState(null);
    expect((await idb.readSyncSnapshot()).todos).toHaveLength(0);
  });

  it("never replays one account's changes into another, and keeps them for their owner", async () => {
    const { group } = await setup();
    let id = "";
    await offline(async () => {
      id = (await repo.syncedTodosApi.create(group.id, "A private")).id;
      await repo.syncedGroupsApi.create("A private group");
    });
    await repo.primeSyncState(null);
    await reload("B");
    expect([...server.tables.groups!, ...server.tables.todos!].filter((item) => item.user_id === "B")).toEqual([]);
    expect((await repo.readSyncedSnapshot()).todos).toEqual([]);

    await reload("A");
    expect(row("todos", id)).toMatchObject({ user_id: "A" });
  });

  it("does not show the previous account's cache if the next one cannot load", async () => {
    await setup();
    server.fail = () => NETWORK_ERROR;
    await reload("B").catch(() => undefined);
    expect((await repo.readSyncedSnapshot().catch(() => ({ todos: [] }))).todos).toEqual([]);
  });

  it("ignores a refresh that finishes after the account changed", async () => {
    await setup();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    server.onRequest = (table) => (table === "activity_logs" ? gate : undefined);
    const slow = reload("A");
    await tick();
    server.onRequest = null;
    const next = reload("B");
    release();
    await Promise.all([slow, next]);
    expect((await repo.readSyncedSnapshot()).todos).toEqual([]);
  });

  it("does not hand untagged changes from an older app version to a different account", async () => {
    const { group } = await setup();
    await idb.writePendingOperation({
      id: "legacy", kind: "todo.create", createdAt: new Date().toISOString(),
      payload: { id: "legacy-todo", groupId: group.id, title: "Legacy" },
    });
    await idb.writeSyncSnapshot({ ...(await idb.readSyncSnapshot()), userId: undefined });
    vi.resetModules();
    repo = await import("../repository");
    await reload("B");
    expect(row("todos", "legacy-todo")).toBeUndefined();
  });

  it("still syncs untagged changes for the account they belong to", async () => {
    const { group } = await setup();
    await idb.writePendingOperation({
      id: "legacy", kind: "todo.create", createdAt: new Date().toISOString(),
      payload: { id: "legacy-todo", groupId: group.id, title: "Legacy" },
    });
    await reload("A");
    expect(row("todos", "legacy-todo")).toMatchObject({ user_id: "A" });
  });
});

describe("recurring tasks", () => {
  const recurring = async (groupId: string, reminder_at: string | null) =>
    repo.syncedTodosApi.create(groupId, "Standup", undefined, { reminder_at, recurrence_rule: "daily" });

  it("schedules the next reminder when one is acknowledged", async () => {
    const { group } = await setup();
    const task = await recurring(group.id, new Date(Date.now() - 60_000).toISOString());
    await repo.syncedTodosApi.acknowledgeReminder(task.id);
    const next = Date.parse(row("todos", task.id)!.reminder_at as string);
    expect(next).toBeGreaterThan(Date.now());
    expect(next).toBeLessThanOrEqual(Date.now() + 86_400_000);
  });

  it("does not skip a day when the reminder is dismissed before completing", async () => {
    const { group } = await setup();
    const due = new Date(Date.now() - 60_000);
    const task = await recurring(group.id, due.toISOString());
    await repo.syncedTodosApi.acknowledgeReminder(task.id);
    await repo.syncedTodosApi.toggleComplete(task.id);
    expect(Date.parse(row("todos", task.id)!.reminder_at as string)).toBe(due.getTime() + 86_400_000);
  });

  it("keeps the 31st within shorter months", async () => {
    const { nextOccurrence } = await import("../recurrence");
    const now = new Date("2026-01-31T10:00:00Z");
    expect(nextOccurrence("2026-01-31T09:00:00Z", "monthly", now)).toBe("2026-02-28T09:00:00.000Z");
    expect(nextOccurrence("2026-01-01T09:00:00Z", "weekly", now)).toBe("2026-02-05T09:00:00.000Z");
  });

  it("clears a one-off reminder when it is acknowledged", async () => {
    const { group } = await setup();
    const task = await repo.syncedTodosApi.create(group.id, "Once", undefined, {
      reminder_at: new Date(Date.now() - 60_000).toISOString(),
    });
    await repo.syncedTodosApi.acknowledgeReminder(task.id);
    expect(row("todos", task.id)?.reminder_at).toBeNull();
  });

  it("rolls a completed recurring task forward to its next date", async () => {
    const { group } = await setup();
    const task = await recurring(group.id, new Date(Date.now() - 60_000).toISOString());
    const result = await repo.syncedTodosApi.toggleComplete(task.id);
    expect(result.is_completed).toBe(0);
    expect(row("todos", task.id)).toMatchObject({ is_completed: 0, recurrence_rule: "daily" });
    expect(Date.parse(row("todos", task.id)!.reminder_at as string)).toBeGreaterThan(Date.now());
    expect(server.tables.activity_logs!.some((entry) => entry.action === "completed")).toBe(true);
  });

  it("rolls forward once when completed offline", async () => {
    const { group } = await setup();
    const task = await recurring(group.id, new Date(Date.now() - 60_000).toISOString());
    let shown: string | null = null;
    await offline(async () => {
      shown = (await repo.syncedTodosApi.toggleComplete(task.id)).reminder_at;
    });
    await reload();
    expect(row("todos", task.id)).toMatchObject({ is_completed: 0, reminder_at: shown });
  });

  it("completes a recurring task normally inside a connection so later steps unblock", async () => {
    const { group, todo } = await setup();
    const task = await recurring(group.id, null);
    await repo.syncedConnectionsApi.create([task.id, todo.id], undefined, "dependency");
    await repo.syncedTodosApi.toggleComplete(task.id);
    expect(row("todos", task.id)?.is_completed).toBe(1);
  });
});

describe("loading remote data", () => {
  it("loads every task when there are more than one page of them", async () => {
    await setup();
    for (let index = 0; index < 2300; index += 1) {
      server.tables.todos!.push({
        id: `bulk-${String(index).padStart(5, "0")}`, user_id: "A", group_id: "g", title: `t${index}`,
        created_at: "2026-01-01T00:00:00+00:00", updated_at: "2026-01-01T00:00:00+00:00", deleted_at: null, is_completed: 0,
      });
    }
    await reload();
    const ids = (await repo.readSyncedSnapshot()).todos.map((item) => item.id);
    expect(new Set(ids).size).toBe(2301);
  });

  it("keeps cached connections when only the connections request fails", async () => {
    const { group, todo } = await setup();
    const other = await repo.syncedTodosApi.create(group.id, "Second");
    await repo.syncedConnectionsApi.create([todo.id, other.id]);
    server.fail = (table, op) => (table === "connections" && op === "select" ? { message: "timeout" } : null);
    await reload();
    expect((await repo.readSyncedSnapshot()).connections).toHaveLength(1);
  });
});

describe("other sync actions", () => {
  it("restores the group too when a task is restored out of a deleted group", async () => {
    const { group, todo } = await setup();
    await repo.syncedGroupsApi.delete(group.id);
    await repo.syncedTrashApi.restore(todo.id);
    expect((await repo.syncedGroupsApi.list()).map((item) => item.id)).toContain(group.id);
    expect(row("todos", todo.id)?.deleted_at).toBeNull();
  });

  it("leaves positions alone when a full connection rejects another task", async () => {
    const { group } = await setup();
    const ids: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      ids.push((await repo.syncedTodosApi.create(group.id, `N${index}`)).id);
    }
    const { id } = await repo.syncedConnectionsApi.create(ids.slice(0, 3), undefined, "branch");
    for (const [child, parent] of [[3, 1], [4, 2], [5, 2], [6, 3]] as const) {
      await repo.syncedConnectionsApi.addItem(id, ids[child]!, ids[parent]!);
    }
    const positions = () => server.tables.connection_items!.map((item) => item.position).sort();
    const before = positions();
    await expect(repo.syncedConnectionsApi.addItem(id, ids[7]!, ids[3]!)).rejects.toThrow(/at most 7/);
    expect(positions()).toEqual(before);
  });

  it("empties a large trash without building an oversized request", async () => {
    await setup();
    for (let index = 0; index < 450; index += 1) {
      server.tables.todos!.push({
        id: `trash-${index}`, user_id: "A", group_id: "g", title: `x${index}`,
        created_at: serverNow(), updated_at: serverNow(), deleted_at: serverNow(), is_completed: 0,
      });
    }
    await reload();
    server.log = [];
    await repo.syncedTrashApi.empty();
    expect(server.tables.todos).toHaveLength(1);
    expect(server.log.length).toBeLessThan(60);
  });
});

describe("trash clean-up", () => {
  const purges = () => server.log.filter((entry) => entry === "rpc purge_expired_trash").length;
  const trashSince = async (id: string, days: number) => {
    await repo.syncedTodosApi.delete(id);
    row("todos", id)!.updated_at = new Date(Date.now() - days * 86_400_000).toISOString();
  };

  it("removes what the server considers expired, here and there", async () => {
    const { group, todo } = await setup();
    const recent = await repo.syncedTodosApi.create(group.id, "Recent");
    await trashSince(todo.id, 31);
    await trashSince(recent.id, 5);
    vi.resetModules();
    repo = await import("../repository");
    await reload();
    expect(row("todos", todo.id)).toBeUndefined();
    expect((await repo.syncedTrashApi.list()).todos.map((item) => item.id)).toEqual([recent.id]);
  });

  it("asks once, not on every return to the app, but again for another account", async () => {
    await setup();
    await reload();
    expect(purges()).toBe(1);
    await reload("B");
    expect(purges()).toBe(2);
  });

  it("still syncs when the server cannot do it", async () => {
    server.fail = (_table, op) => (op === "rpc" ? { message: "Could not find the function" } : null);
    const { todo } = await setup();
    expect((await repo.readSyncedSnapshot()).todos.map((item) => item.id)).toEqual([todo.id]);
    expect(purges()).toBe(1);
  });

  it("tries again later when the network failed", async () => {
    server.fail = (_table, op) => (op === "rpc" ? NETWORK_ERROR : null);
    await setup();
    server.fail = null;
    await reload();
    expect(purges()).toBe(3);
  });
});
