/**
 * Minimal in-memory stand-in for the parts of supabase-js the sync repository
 * uses. It reproduces the server behaviour that matters for sync: the
 * updated_at touch trigger, the unique-title indexes and the 1000-row cap.
 */
type Row = Record<string, unknown>;
type FakeError = { message: string };

const TOUCHED = new Set(["groups", "todos", "connections"]);

function createServer() {
  return {
  tables: {} as Record<string, Row[]>,
  log: [] as string[],
  maxRows: 1000,
  /** Whose token the client holds. As with RLS, everyone else's rows are invisible. */
  authUser: null as string | null,
  fail: null as null | ((table: string, op: string) => FakeError | null),
  /** The server does the work, but the answer never arrives. */
  loseResponse: null as null | ((table: string, op: string) => boolean),
  onRequest: null as null | ((table: string, op: string) => void | Promise<void>),
  listeners: [] as Array<{ table: string; callback: (change: unknown) => void }>,
  /** Tells every subscriber about a write, the device that made it included. */
  announce(table: string, eventType: string, row: Row) {
    const sent = { ...row };
    for (const key of ["created_at", "updated_at"]) {
      if (sent[key]) sent[key] = String(sent[key]).replace("Z", "+00:00");
    }
    for (const listener of this.listeners) {
      if (listener.table === table) listener.callback({ table, eventType, new: sent, errors: null });
    }
  },
  reset() {
    this.tables = {
      groups: [],
      todos: [],
      connections: [],
      connection_items: [],
      activity_logs: [],
    };
    this.log = [];
    this.maxRows = 1000;
    this.authUser = null;
    this.fail = null;
    this.onRequest = null;
    this.loseResponse = null;
    this.listeners = [];
  },
  };
}

// Kept on globalThis so it is the same "server" after vi.resetModules(), which
// the tests use to simulate restarting the app.
const shared = globalThis as unknown as { __fakeSyncServer?: ReturnType<typeof createServer> };
export const server = (shared.__fakeSyncServer ??= createServer());

// Postgres returns "+00:00" with microseconds, unlike Date#toISOString.
let lastTouch = 0;
export function serverNow() {
  lastTouch = Math.max(lastTouch + 1, Date.now());
  return new Date(lastTouch).toISOString().replace("Z", "456+00:00");
}

function uniqueViolation(table: string, rows: Row[]): FakeError | null {
  const seen = new Set<string>();
  for (const row of rows) {
    let key: string | null = null;
    if (table === "todos" && !row.deleted_at) {
      key = `${row.user_id}|${row.group_id}|${String(row.title).toLowerCase()}`;
    } else if (table === "groups") {
      key = `${row.user_id}|${String(row.name).toLowerCase()}`;
    }
    if (!key) continue;
    if (seen.has(key)) {
      const index = table === "todos" ? "todos_user_group_title_active_unique" : "groups_user_name_unique";
      return { message: `duplicate key value violates unique constraint "${index}"` };
    }
    seen.add(key);
  }
  return null;
}

class Query {
  private filters: Array<(row: Row) => boolean> = [];
  private op: "select" | "insert" | "update" | "delete" = "select";
  private body: Row | Row[] = [];
  private orders: Array<[string, boolean]> = [];
  private max = Infinity;
  private window: [number, number] | null = null;
  private single = false;

  constructor(private table: string) {}

  select() { return this; }
  insert(body: Row | Row[]) { this.op = "insert"; this.body = body; return this; }
  update(body: Row) { this.op = "update"; this.body = body; return this; }
  delete() { this.op = "delete"; return this; }
  eq(key: string, value: unknown) { this.filters.push((row) => row[key] === value); return this; }
  is(key: string, value: unknown) { this.filters.push((row) => (row[key] ?? null) === value); return this; }
  not(key: string, _op: string, value: unknown) { this.filters.push((row) => (row[key] ?? null) !== value); return this; }
  in(key: string, values: unknown[]) { this.filters.push((row) => values.includes(row[key])); return this; }
  order(key: string, options?: { ascending?: boolean }) { this.orders.push([key, options?.ascending !== false]); return this; }
  limit(count: number) { this.max = count; return this; }
  range(from: number, to: number) { this.window = [from, to]; return this; }
  maybeSingle() { this.single = true; return this; }

  then<T>(resolve: (value: unknown) => T, reject?: (reason: unknown) => T) {
    return this.run().then(resolve, reject);
  }

  private async run() {
    const result = await this.execute();
    return server.loseResponse?.(this.table, this.op)
      ? { data: null, error: { message: "TypeError: Failed to fetch" }, count: null }
      : result;
  }

  private async execute() {
    server.log.push(`${this.op} ${this.table}`);
    await server.onRequest?.(this.table, this.op);
    const failure = server.fail?.(this.table, this.op);
    if (failure) return { data: null, error: failure, count: null };

    const rows = server.tables[this.table]!;
    const visible = rows.filter((row) => server.authUser && (!row.user_id || row.user_id === server.authUser));
    const matches = visible.filter((row) => this.filters.every((filter) => filter(row)));

    if (this.op === "insert") {
      const next = [...rows, ...[this.body].flat().map((row) => ({ ...row }))];
      const violation = uniqueViolation(this.table, next);
      if (violation) return { data: null, error: violation, count: null };
      server.tables[this.table] = next;
      for (const row of next.slice(rows.length)) server.announce(this.table, "INSERT", row);
      return { data: null, error: null, count: null };
    }
    if (this.op === "delete") {
      server.tables[this.table] = rows.filter((row) => !matches.includes(row));
      return { data: null, error: null, count: null };
    }

    let result = matches;
    if (this.op === "update") {
      const touched = TOUCHED.has(this.table) ? { updated_at: serverNow() } : {};
      const replaced = new Map(matches.map((row) => [row, { ...row, ...(this.body as Row), ...touched }]));
      const next = rows.map((row) => replaced.get(row) ?? row);
      const violation = uniqueViolation(this.table, next);
      if (violation) return { data: null, error: violation, count: null };
      server.tables[this.table] = next;
      result = [...replaced.values()];
      for (const row of result) server.announce(this.table, "UPDATE", row);
    }

    result = result.map((row) => ({ ...row })).sort((a, b) => {
      for (const [key, ascending] of this.orders) {
        const left = a[key] as string | number;
        const right = b[key] as string | number;
        if (left !== right) return (left < right ? -1 : 1) * (ascending ? 1 : -1);
      }
      return 0;
    });
    const count = result.length;
    if (this.window) result = result.slice(this.window[0], this.window[1] + 1);
    result = result.slice(0, Math.min(this.max, server.maxRows));
    return { data: this.single ? result[0] ?? null : result, error: null, count };
  }
}

export const supabase = {
  rpc: async (name: string) => {
    server.log.push(`rpc ${name}`);
    const failure = server.fail?.(name, "rpc");
    if (failure) return { data: null, error: failure };
    const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
    server.tables.todos = server.tables.todos!.filter(
      (row) => !(row.user_id === server.authUser && row.deleted_at && (row.updated_at as string) < cutoff)
    );
    return { data: null, error: null };
  },
  from: (table: string) => new Query(table),
  channel: () => {
    const channel = {
      on(_type: string, filter: { table: string }, callback: (change: unknown) => void) {
        server.listeners.push({ table: filter.table, callback });
        return channel;
      },
      subscribe: () => channel,
      unsubscribe: () => void (server.listeners = []),
    };
    return channel;
  },
  auth: {
    getSession: async () => ({
      data: { session: server.authUser ? { user: { id: server.authUser } } : null },
      error: null,
    }),
  },
};
