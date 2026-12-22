import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { dataDir } from "../lib/dataDir.js";
import { readServerConfig } from "../lib/serverConfig.js";
import { createTestContext } from "./helpers.js";

let ctx: ReturnType<typeof createTestContext>;
beforeEach(() => { ctx = createTestContext(); });
afterEach(() => { ctx.cleanup(); });

it("never runs tests against the real data folder", () => {
  expect(dataDir().startsWith(os.tmpdir())).toBe(true);
});

describe("server address", () => {
  it("is only reachable from this computer by default", () => {
    expect(readServerConfig({})).toEqual({ host: "127.0.0.1", allowedHosts: [], exposed: false });
    expect(readServerConfig({ NODES_HOST: "  " }).host).toBe("127.0.0.1");
  });

  it("needs an explicit setting to listen on the network", () => {
    expect(
      readServerConfig({ NODES_HOST: "0.0.0.0", NODES_ALLOWED_HOSTS: "192.168.1.5, My-Mac.local," })
    ).toEqual({ host: "0.0.0.0", allowedHosts: ["192.168.1.5", "my-mac.local"], exposed: true });
    expect(readServerConfig({ NODES_HOST: "192.168.1.5" }).allowedHosts).toContain("192.168.1.5");
    expect(readServerConfig({ NODES_HOST: "localhost" }).exposed).toBe(false);
  });
});

describe("requests from other websites", () => {
  const create = (headers: Record<string, string>, app = ctx.app) =>
    app.request("/api/groups", { method: "POST", headers, body: JSON.stringify({ name: "Work" }) });
  const groupCount = () => ctx.sqlite.prepare("select count(*) as n from groups").get() as { n: number };

  it.each(["https://evil.example", "null", "http://localhost.evil.example", "http://192.168.1.5:3000", "nonsense"])(
    "rejects origin %s without changing anything",
    async (origin) => {
      const res = await create({ "Content-Type": "text/plain", Origin: origin });
      expect(res.status).toBe(403);
      expect(groupCount().n).toBe(0);
    }
  );

  it.each(["http://localhost:3000", "http://127.0.0.1:4173", "http://[::1]:3000"])(
    "accepts the app itself at %s",
    async (origin) => {
      expect((await create({ "Content-Type": "application/json", Origin: origin })).status).toBe(201);
    }
  );

  it("accepts tools that send no origin", async () => {
    expect((await create({ "Content-Type": "application/json" })).status).toBe(201);
  });

  // DNS rebinding: a website points its own domain at 127.0.0.1.
  it.each(["evil.example:8080", "localhost.evil.example", "192.168.1.5:3000", ""])(
    "rejects host '%s'",
    async (host) => {
      expect((await ctx.app.request("/api/groups", { headers: { Host: host } })).status).toBe(403);
      expect((await ctx.app.request("/api/sync/export", { headers: { Host: host } })).status).toBe(403);
    }
  );

  it.each(["localhost:8080", "LOCALHOST:3000", "127.0.0.1:8080", "[::1]:8080"])("accepts host %s", async (host) => {
    expect((await ctx.app.request("/api/groups", { headers: { Host: host } })).status).toBe(200);
  });

  it("accepts addresses that were allowed explicitly", async () => {
    const app = createApp(ctx.dbOverride, { allowedHosts: ["192.168.1.5"] });
    const lan = { Host: "192.168.1.5:3000", Origin: "http://192.168.1.5:3000", "Content-Type": "application/json" };
    expect((await create(lan, app)).status).toBe(201);
    expect((await create({ ...lan, Host: "192.168.1.6:3000" }, app)).status).toBe(403);
  });
});

describe("request size", () => {
  const MB = 1024 * 1024;
  let server: ReturnType<typeof serve>;
  beforeEach(async () => {
    await new Promise<void>((resolve) => {
      server = serve({ fetch: ctx.app.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve());
    });
  });
  afterEach(() => { server.close(); });

  const post = (url: string, bytes: number, chunked = false) =>
    new Promise<number>((resolve, reject) => {
      const body = JSON.stringify({ name: "x".repeat(bytes) });
      const req = http.request(
        {
          host: "127.0.0.1",
          port: (server.address() as AddressInfo).port,
          path: url,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(chunked ? {} : { "Content-Length": Buffer.byteLength(body) }),
          },
        },
        (res) => { res.resume(); resolve(res.statusCode!); }
      );
      req.on("error", reject);
      if (chunked) req.write(body.slice(0, 10));
      req.end(chunked ? body.slice(10) : body);
    });

  /** Announces a size without sending it; the server has to refuse right away. */
  const announce = (url: string, bytes: number) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: (server.address() as AddressInfo).port,
          path: url,
          method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": bytes },
        },
        (res) => { resolve(res.statusCode!); req.destroy(); }
      );
      req.on("error", reject);
      req.flushHeaders();
    });

  it("rejects oversized bodies", async () => {
    expect(await announce("/api/groups", 2 * MB)).toBe(413);
  });

  it("rejects them when the size is not declared up front", async () => {
    expect(await post("/api/groups", 2 * MB, true)).toBeGreaterThanOrEqual(400);
  });

  it("still allows large sync packages, up to a limit", async () => {
    // Read in full, then refused as "not a sync package" rather than "too large".
    expect(await post("/api/sync/import", 5 * MB)).toBe(400);
    expect(await announce("/api/sync/import", 51 * MB)).toBe(413);
  });
});

describe("file ids", () => {
  const outside = () => path.join(dataDir(), "outside.json");
  const payload = {
    id: "outside", label: "x", name: "x", created_at: "2026-01-01", description: null, counts: {},
    snapshot: { groups: [], todos: [], connections: [], connection_items: [], activity_logs: [] },
  };
  beforeEach(() => {
    fs.mkdirSync(path.join(dataDir(), "backups"), { recursive: true });
    fs.mkdirSync(path.join(dataDir(), "templates"), { recursive: true });
    fs.writeFileSync(outside(), JSON.stringify(payload));
    ctx.sqlite
      .prepare("insert into groups (id, name, position, created_at, updated_at) values ('g', 'Keep', 0, '2026', '2026')")
      .run();
  });
  afterEach(() => { fs.rmSync(outside(), { force: true }); });

  const ids = ["..%2Foutside", "%2e%2e%2foutside", "..%5Coutside", "x%2F..%2F..%2Foutside", "outside%00", encodeURIComponent(path.join(dataDir(), "outside"))];
  const routes: Array<[string, (id: string) => string]> = [
    ["POST", (id) => `/api/backups/${id}/restore`],
    ["GET", (id) => `/api/backups/${id}/todos/t`],
    ["POST", (id) => `/api/backups/${id}/todos/t/restore`],
    ["DELETE", (id) => `/api/backups/${id}`],
    ["POST", (id) => `/api/templates/${id}/apply`],
    ["DELETE", (id) => `/api/templates/${id}`],
  ];

  for (const [method, url] of routes) {
    it.each(ids)(`${method} ${url(":id")} stays inside its folder for %s`, async (id) => {
      const res = await ctx.app.request(url(id), {
        method,
        ...(method === "POST"
          ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ group_id: "g" }) }
          : {}),
      });
      expect(res.status).toBe(404);
      expect((await res.json()).error).toMatch(/^(Backup|Template) not found$/);
      expect(fs.existsSync(outside())).toBe(true);
      expect(ctx.sqlite.prepare("select name from groups").all()).toEqual([{ name: "Keep" }]);
    });
  }
});
