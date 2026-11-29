import { describe, expect, test } from "bun:test";
import { initAstrakeServer } from "../src/runtime";

// Tests for LS-11: Structured Query Interface (QueryExecutor)
// Uses inline resources for isolation.

describe("QueryExecutor (LS-11)", () => {
  test("rejects unknown resource", async () => {
    const server = await initAstrakeServer({
      name: "fixture",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: "sqlite://:memory:" },
      resources: [{
        resource: "product",
        fields: { name: { type: "string", required: true } }
      } as any]
    });

    const result = await server.query.execute(
      { resource: "nonexistent" },
      { resources: server.resources, database: server.database }
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("nonexistent");
    }

    await server.close();
  });

  test("rejects unknown filter field", async () => {
    const server = await initAstrakeServer({
      name: "fixture",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: "sqlite://:memory:" },
      resources: [{
        resource: "widget",
        fields: { name: { type: "string", required: true } }
      } as any]
    });

    const result = await server.query.execute(
      {
        resource: "widget",
        filters: [{ field: "unknownField", value: "test" }]
      },
      { resources: server.resources, database: server.database }
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("unknownField");
    }

    await server.close();
  });

  test("returns all rows for valid query", async () => {
    const server = await initAstrakeServer({
      name: "fixture",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: "sqlite://:memory:" },
      resources: [{
        resource: "item",
        fields: {
          name: { type: "string", required: true },
          price: { type: "number", required: true }
        }
      } as any]
    });

    // Seed data via HTTP
    await server.app.request("/api/v1/item", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Widget A", price: 10 })
    });
    await server.app.request("/api/v1/item", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Widget B", price: 20 })
    });

    const result = await server.query.execute(
      { resource: "item" },
      { resources: server.resources, database: server.database }
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.length).toBe(2);
    }

    await server.close();
  });

  test("filter eq returns only matching rows", async () => {
    const server = await initAstrakeServer({
      name: "fixture",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: "sqlite://:memory:" },
      resources: [{
        resource: "cat",
        fields: {
          color: { type: "string", required: true }
        }
      } as any]
    });

    await server.app.request("/api/v1/cat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ color: "red" })
    });
    await server.app.request("/api/v1/cat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ color: "blue" })
    });

    const result = await server.query.execute(
      {
        resource: "cat",
        filters: [{ field: "color", value: "red" }]
      },
      { resources: server.resources, database: server.database }
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.length).toBe(1);
      expect(result.data[0]?.color).toBe("red");
    }

    await server.close();
  });

  test("limit restricts result count", async () => {
    const server = await initAstrakeServer({
      name: "fixture",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: "sqlite://:memory:" },
      resources: [{
        resource: "log",
        fields: { message: { type: "string", required: true } }
      } as any]
    });

    for (let i = 0; i < 5; i++) {
      await server.app.request("/api/v1/log", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: `Log ${i}` })
      });
    }

    const result = await server.query.execute(
      { resource: "log", limit: 3 },
      { resources: server.resources, database: server.database }
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.length).toBe(3);
    }

    await server.close();
  });

  test("query executor is exposed on server instance", async () => {
    const server = await initAstrakeServer({
      name: "fixture",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: "sqlite://:memory:" },
      resources: []
    });

    expect(server.query).toBeDefined();
    expect(typeof server.query.execute).toBe("function");

    await server.close();
  });
});
