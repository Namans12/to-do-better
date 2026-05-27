import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestContext } from "./helpers.js";

describe("Graph Layouts API", () => {
  let ctx: ReturnType<typeof createTestContext>;

  beforeEach(() => {
    ctx = createTestContext();
  });

  afterEach(() => {
    ctx.cleanup();
  });

  async function createGroup(name = "Graph Group") {
    const res = await ctx.app.request("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    const body = await res.json();
    return body.data as { id: string };
  }

  it("returns null when a group has no saved layout", async () => {
    const group = await createGroup();
    const res = await ctx.app.request(`/api/graph-layouts/${group.id}`);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toBeNull();
  });

  it("stores and returns graph positions for a group", async () => {
    const group = await createGroup();
    const positions = {
      a: { x: 120, y: 200 },
      b: { x: 340, y: 420 },
    };

    const saveRes = await ctx.app.request(`/api/graph-layouts/${group.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ positions }),
    });
    const saveBody = await saveRes.json();

    expect(saveRes.status).toBe(200);
    expect(saveBody.data.group_id).toBe(group.id);
    expect(saveBody.data.positions).toEqual(positions);

    const fetchRes = await ctx.app.request(`/api/graph-layouts/${group.id}`);
    const fetchBody = await fetchRes.json();

    expect(fetchRes.status).toBe(200);
    expect(fetchBody.data.positions).toEqual(positions);
  });

  it("rejects malformed position payloads", async () => {
    const group = await createGroup();
    const res = await ctx.app.request(`/api/graph-layouts/${group.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ positions: { broken: { x: "left", y: 20 } } }),
    });
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toContain("positions");
  });
});
