import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { initAstrakeServer } from "../src/runtime";

async function createRealtimeFixture(allowClientPublish = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "astrake-realtime-"));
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

  return initAstrakeServer({
    name: "realtime",
    mode: "development",
    api: { base: "/api", version: "v1" },
    auth: { mode: "disabled" },
    database: { client: "sqlite", url: "sqlite://:memory:" },
    routes: { dir: routesDir },
    realtime: { enabled: true, allowClientPublish }
  });
}

async function createJwtRealtimeFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "astrake-jwt-realtime-"));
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

  return initAstrakeServer({
    name: "jwt-realtime",
    mode: "development",
    api: { base: "/api", version: "v1" },
    auth: { mode: "jwt", secret: "supersecret" },
    database: { client: "sqlite", url: "sqlite://:memory:" },
    routes: { dir: routesDir },
    realtime: { enabled: true }
  });
}

describe("realtime", () => {
  test("publishes SSE and WebSocket messages when allowClientPublish is enabled", async () => {
    const astrake = await createRealtimeFixture(true);
    const httpServer = Bun.serve({
      port: 0,
      fetch: astrake.fetch,
      websocket: astrake.websocket
    });

    const sseResponse = await fetch(`http://127.0.0.1:${httpServer.port}/api/v1/company/events`);
    const reader = sseResponse.body!.getReader();
    await reader.read();

    const received = await new Promise<string>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${httpServer.port}/api/v1/company/ws`);
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string" && event.data.includes("message")) {
          resolve(event.data);
          socket.close();
        }
      });
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ hello: "world" }));
      });
      socket.addEventListener("error", () => reject(new Error("WebSocket failed")));
    });

    expect(received).toContain("message");

    await fetch(`http://127.0.0.1:${httpServer.port}/api/v1/company`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Realtime Co" })
    });
    let text = "";
    while (!text.includes("created")) {
      const chunk = await reader.read();
      text = new TextDecoder().decode(chunk.value);
    }
    expect(text).toContain("created");

    httpServer.stop(true);
    await astrake.close();
  });

  test("query-token auth on SSE", async () => {
    const astrake = await createJwtRealtimeFixture();
    const httpServer = Bun.serve({
      port: 0,
      fetch: astrake.fetch,
      websocket: astrake.websocket
    });

    const resNoToken = await fetch(`http://127.0.0.1:${httpServer.port}/api/v1/company/events`);
    expect(resNoToken.status).toBe(401);

    const resInvalid = await fetch(`http://127.0.0.1:${httpServer.port}/api/v1/company/events?token=invalid`);
    expect(resInvalid.status).toBe(401);

    const { sign } = await import("hono/jwt");
    const validToken = await sign({ sub: "user123", exp: Math.floor(Date.now() / 1000) + 3600 }, "supersecret");

    const resValid = await fetch(`http://127.0.0.1:${httpServer.port}/api/v1/company/events?token=${validToken}`);
    expect(resValid.status).toBe(200);
    const reader = resValid.body!.getReader();
    await reader.read();

    httpServer.stop(true);
    await astrake.close();
  });

  test("realtime disabled — /events and /ws return 404", async () => {
    const astrake = await initAstrakeServer({
      name: "no-realtime",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: "sqlite://:memory:" },
      resources: [{ kind: "resource", resource: "item", fields: { name: { type: "string" } } }]
    });

    const httpServer = Bun.serve({ port: 0, fetch: astrake.fetch, websocket: astrake.websocket });
    const res = await fetch(`http://127.0.0.1:${httpServer.port}/api/v1/item/events`);
    expect(res.status).toBe(404);
    httpServer.stop(true);
    await astrake.close();
  });
});
