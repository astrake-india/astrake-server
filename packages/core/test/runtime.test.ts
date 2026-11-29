import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { initAstrakeServer } from "../src/runtime";

async function createFixtureApp() {
  const root = await mkdtemp(path.join(os.tmpdir(), "astrake-runtime-"));
  const routesDir = path.join(root, "routes");
  await mkdir(routesDir, { recursive: true });
  await writeFile(
    path.join(routesDir, "company.ts"),
    `export default {
  kind: "resource",
  resource: "company",
  fields: {
    name: { type: "string", required: true, filterable: true, sortable: true },
    active: { type: "boolean", default: true, filterable: true }
  },
  query: { defaultPageSize: 10, maxPageSize: 50 }
};`
  );

  const server = await initAstrakeServer({
    name: "fixture",
    mode: "development",
    api: { base: "/api", version: "v1" },
    auth: { mode: "disabled" },
    database: { client: "sqlite", url: "sqlite://:memory:" },
    routes: { dir: routesDir }
  });

  return { root, server };
}

describe("initAstrakeServer", () => {
  test("discovers routes and serves CRUD + docs", async () => {
    const { server } = await createFixtureApp();
    const createResponse = await server.app.request("/api/v1/company", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Acme" })
    });
    const created = await createResponse.json() as { data: { name: string } };
    expect(createResponse.status).toBe(201);
    expect(created.data.name).toBe("Acme");

    const listResponse = await server.app.request("/api/v1/company");
    const listed = await listResponse.json() as { data: unknown[]; total: number };
    expect(listed.data.length).toBe(1);
    expect(listed.total).toBe(1);

    const docsResponse = await server.app.request("/__astrake/openapi.json");
    const docs = await docsResponse.json() as { paths: Record<string, unknown> };
    expect(docs.paths["/api/v1/company"]).toBeDefined();

    await server.close();
  });

  test("emits resource and db events", async () => {
    const { server } = await createFixtureApp();
    const seen: string[] = [];
    server.events.on("resource:create:after", () => seen.push("resource"));
    server.events.on("db:transaction:after", () => seen.push("db"));

    await server.app.request("/api/v1/company", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Orbit" })
    });

    expect(seen).toContain("resource");
    expect(seen).toContain("db");
    await server.close();
  });

  test("enforces static auth in production", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "astrake-auth-"));
    const routesDir = path.join(root, "routes");
    await mkdir(routesDir, { recursive: true });
    await writeFile(
      path.join(routesDir, "company.ts"),
      `export default {
  kind: "resource",
  resource: "company",
  fields: { name: { type: "string", required: true } }
};`
    );
    const server = await initAstrakeServer({
      name: "secure",
      mode: "production",
      api: { base: "/api", version: "v1" },
      auth: { mode: "static", token: "secret" },
      database: { client: "sqlite", url: "sqlite://:memory:" },
      routes: { dir: routesDir }
    });

    const denied = await server.app.request("/api/v1/company");
    expect(denied.status).toBe(401);

    const allowed = await server.app.request("/api/v1/company", {
      headers: { authorization: "Bearer secret" }
    });
    expect(allowed.status).toBe(200);
    await server.close();
  });

  test("exposes apiPrefix getter", async () => {
    const { server } = await createFixtureApp();
    expect(server.apiPrefix).toBe("/api/v1");
    await server.close();
  });

  test("mountModule mounts custom router", async () => {
    const { server } = await createFixtureApp();
    const { Hono } = await import("hono");
    const router = new Hono();
    router.get("/hello", (c) => c.text("world"));
    server.mountModule("/custom", router);
    
    const res = await server.app.request("/api/v1/custom/hello");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("world");
    await server.close();
  });

  test("createModuleContext returns correct shape", async () => {
    const { server } = await createFixtureApp();
    const { createModuleContext } = await import("../src/runtime");
    const ctx = createModuleContext(server);
    
    expect(ctx.db).toBeDefined();
    expect(ctx.auth).toBeDefined();
    expect(ctx.logAudit).toBeTypeOf("function");
    await server.close();
  });
});
