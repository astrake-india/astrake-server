import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { initAstrakeServer } from "../src/runtime";

async function createConstraintApp() {
  const root = await mkdtemp(path.join(os.tmpdir(), "astrake-constraints-"));
  const routesDir = path.join(root, "routes");
  await mkdir(routesDir, { recursive: true });
  await writeFile(
    path.join(routesDir, "product.ts"),
    `export default {
  kind: "resource",
  resource: "product",
  fields: {
    sku: { type: "string", required: true, unique: true },
    name: { type: "string", required: true, indexed: true },
    category: { type: "string" }
  }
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

describe("Unique constraints", () => {
  test("duplicate unique field throws error", async () => {
    const { server } = await createConstraintApp();

    const first = await server.app.request("/api/v1/product", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sku: "SKU-001", name: "Widget A" })
    });
    expect(first.status).toBe(201);

    const duplicate = await server.app.request("/api/v1/product", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sku: "SKU-001", name: "Widget B" })
    });
    // Should fail due to unique constraint (returns 409)
    expect(duplicate.status).toBe(409);

    await server.close();
  });

  test("different unique values succeed", async () => {
    const { server } = await createConstraintApp();

    const first = await server.app.request("/api/v1/product", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sku: "SKU-A", name: "Widget A" })
    });
    expect(first.status).toBe(201);

    const second = await server.app.request("/api/v1/product", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sku: "SKU-B", name: "Widget B" })
    });
    expect(second.status).toBe(201);

    await server.close();
  });
});
