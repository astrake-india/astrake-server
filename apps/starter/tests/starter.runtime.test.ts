import { describe, expect, test } from "bun:test";
import { initAstrakeServer, resolveAstrakeConfig, defineResource } from "@astrake/server";
import { readFile } from "node:fs/promises";
import path from "node:path";

function createJwt(payload: Record<string, unknown>, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const data = `${header}.${body}`;
  const key = new TextEncoder().encode(secret);
  const signature = new Bun.CryptoHasher("sha256", key).update(data).digest("base64url");
  return `${data}.${signature}`;
}

describe("LP-03 · blockDestructive defaults", () => {
  test("resolveAstrakeConfig in production sets blockDestructive=true", () => {
    const config = resolveAstrakeConfig(
      {
        name: "test-prod-destructive",
        mode: "production",
        api: { base: "/api", version: "v1" },
        auth: { mode: "static", token: "secret" },
        database: { client: "sqlite", url: ":memory:" }
      },
      process.cwd()
    );
    expect(config.migrations.blockDestructive).toBe(true);
  });

  test("resolveAstrakeConfig in development leaves blockDestructive=false", () => {
    const config = resolveAstrakeConfig(
      {
        name: "test-dev-destructive",
        mode: "development",
        api: { base: "/api", version: "v1" },
        auth: { mode: "disabled" },
        database: { client: "sqlite", url: ":memory:" }
      },
      process.cwd()
    );
    expect(config.migrations.blockDestructive).toBe(false);
  });

  test("explicit blockDestructive=false in production is honoured", () => {
    const config = resolveAstrakeConfig(
      {
        name: "test-prod-explicit-destructive",
        mode: "production",
        api: { base: "/api", version: "v1" },
        auth: { mode: "static", token: "secret" },
        database: { client: "sqlite", url: ":memory:" },
        migrations: { blockDestructive: false }
      },
      process.cwd()
    );
    expect(config.migrations.blockDestructive).toBe(false);
  });
});

describe("LP-02 · autoBackup defaults", () => {
  test("resolveAstrakeConfig in production on sqlite sets autoBackup=true", () => {
    const config = resolveAstrakeConfig(
      {
        name: "test-prod-backup",
        mode: "production",
        api: { base: "/api", version: "v1" },
        auth: { mode: "static", token: "secret" },
        database: { client: "sqlite", url: "sqlite://./prod.db" }
      },
      process.cwd()
    );
    expect(config.database.autoBackup).toBe(true);
  });

  test("resolveAstrakeConfig in development on sqlite leaves autoBackup=false", () => {
    const config = resolveAstrakeConfig(
      {
        name: "test-dev-backup",
        mode: "development",
        api: { base: "/api", version: "v1" },
        auth: { mode: "disabled" },
        database: { client: "sqlite", url: "sqlite://./dev.db" }
      },
      process.cwd()
    );
    expect(config.database.autoBackup).toBe(false);
  });

  test("explicit autoBackup=true in development is honoured", () => {
    const config = resolveAstrakeConfig(
      {
        name: "test-dev-explicit-backup",
        mode: "development",
        api: { base: "/api", version: "v1" },
        auth: { mode: "disabled" },
        database: { client: "sqlite", url: "sqlite://./dev.db", autoBackup: true }
      },
      process.cwd()
    );
    expect(config.database.autoBackup).toBe(true);
  });
});

describe("LP-05 · Realtime routes opt-in", () => {
  test("GET /api/v1/todos/events returns 200 when realtime is enabled in real config", async () => {
    const configPath = path.join(import.meta.dir, "../astrake.config.ts");
    const server = await initAstrakeServer(configPath);

    const todosRes = await server.app.request("/api/v1/todos");
    expect(todosRes.status).toBe(200);

    const eventsRes = await server.app.request("/api/v1/todos/events");
    expect(eventsRes.status).toBe(200);

    await server.close();
  });

  test("GET /api/v1/todos/events returns 404 when realtime is disabled", async () => {
    const server = await initAstrakeServer({
      name: "test-realtime-disabled",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: ":memory:" },
      realtime: { enabled: false },
      routes: { dir: path.join(import.meta.dir, "../src/resources") }
    });

    const eventsRes = await server.app.request("/api/v1/todos/events");
    expect(eventsRes.status).toBe(404);

    await server.close();
  });
});

describe("LP-01 · embeddedFiles migration source", () => {
  test("migration applies from embeddedFiles and GET /api/v1/todos returns 200", async () => {
    const initialSchemaSql = await readFile(
      path.join(import.meta.dir, "../migrations/sqlite/20260524_001_initial_schema.sql"),
      "utf8"
    );

    const server = await initAstrakeServer({
      name: "test-embedded-migrations",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: ":memory:" },
      migrations: {
        embeddedFiles: {
          "20260524_001_initial_schema.sql": initialSchemaSql
        }
      },
      routes: { dir: path.join(import.meta.dir, "../src/resources") }
    });

    const response = await server.app.request("/api/v1/todos");
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.ok).toBe(true);
    expect(Array.isArray(body.data)).toBe(true);

    await server.close();
  });
});

describe("LP-04 · JWT afterVerify hook", () => {
  test("non-admin token is rejected with 403 and admin token succeeds with 200", async () => {
    const secret = "starter-jwt-secret";
    const server = await initAstrakeServer({
      name: "test-jwt-after-verify",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: {
        mode: "jwt",
        secret,
        customClaims: { fields: ["role"] },
        afterVerify: (auth) => {
          if (auth.claims?.role !== "admin") {
            return new Response("Forbidden", { status: 403 });
          }
        }
      },
      database: { client: "sqlite", url: ":memory:" },
      resources: [
        defineResource({
          resource: "items",
          fields: {
            title: { type: "string" }
          },
          auth: { mode: "inherit" }
        })
      ]
    });

    const exp = Math.floor(Date.now() / 1000) + 3600;
    const memberToken = createJwt({ sub: "member-1", role: "member", exp }, secret);
    const memberRes = await server.app.request("/api/v1/items", {
      headers: { Authorization: `Bearer ${memberToken}` }
    });
    expect(memberRes.status).toBe(403);
    expect(await memberRes.text()).toBe("Forbidden");

    const adminToken = createJwt({ sub: "admin-1", role: "admin", exp }, secret);
    const adminRes = await server.app.request("/api/v1/items", {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    expect(adminRes.status).toBe(200);
    const adminBody = await adminRes.json() as any;
    expect(adminBody.ok).toBe(true);

    await server.close();
  });
});
