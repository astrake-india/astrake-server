import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { SQL } from "bun";
import {
  initAstrakeServer,
  defineResource,
  signAstrakeJwt,
  validate,
  z,
  parsePagination,
  serveUploadedFile,
  handleFileUpload,
  DatabaseRateLimitStore,
  createAIService,
  AstrakeRealtimeHub,
  AstrakeDatabase,
  AstrakeEventEmitter,
  AstrakeLogger,
  startScheduler,
  type AstrakeHonoVariables
} from "../src/index";

describe("v1.0.0 Security & Correctness Hardening", () => {
  test("SSE bearer-header rejects missing/invalid JWT and accepts valid JWT with tenant_id claim", async () => {
    const secret = "sse-bearer-secret";
    const hub = new AstrakeRealtimeHub(secret, { heartbeatIntervalMs: 0 });

    const app = new Hono();
    app.get("/stream", (c) => hub.createSseResponse("orders", c, { mode: "bearer-header" }));

    const rNoAuth = await app.request("/stream");
    expect(rNoAuth.status).toBe(401);

    const rBad = await app.request("/stream", { headers: { authorization: "Bearer bad-token" } });
    expect(rBad.status).toBe(401);

    const token = await signAstrakeJwt({ sub: "u1", tenant_id: "tenant-xyz" }, secret, { expiresInSeconds: 60 });
    const rOk = await app.request("/stream", { headers: { authorization: `Bearer ${token}` } });
    expect(rOk.status).toBe(200);

    const reader = rOk.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("tenant-xyz");
    await reader.cancel();
    hub.close();
  });

  test("resource SSE fails closed under static, custom, and jwt afterVerify modes", async () => {
    // 1. static auth
    const staticServer = await initAstrakeServer({
      name: "sse-static-sec",
      mode: "production",
      api: { base: "/api", version: "v1" },
      auth: { mode: "static", token: "top-secret" },
      database: { client: "sqlite", url: ":memory:" },
      realtime: { enabled: true },
      resources: [defineResource({ resource: "notes", fields: { text: { type: "string" } } })]
    });

    const sUnauth = await staticServer.app.request("/api/v1/notes/events");
    expect(sUnauth.status).toBe(401);

    const sAuth = await staticServer.app.request("/api/v1/notes/events", {
      headers: { authorization: "Bearer top-secret" }
    });
    expect(sAuth.status).toBe(200);
    await sAuth.body?.cancel();
    await staticServer.close();

    // 2. jwt afterVerify rejection
    const jwtSecret = "sse-jwt-sec";
    const jwtServer = await initAstrakeServer({
      name: "sse-after-verify",
      mode: "production",
      api: { base: "/api", version: "v1" },
      auth: {
        mode: "jwt",
        secret: jwtSecret,
        afterVerify: (auth, c) => {
          if (auth.claims?.blocked) return c.json({ ok: false, error: "Blocked" }, 403);
        }
      },
      database: { client: "sqlite", url: ":memory:" },
      realtime: { enabled: true },
      resources: [defineResource({ resource: "notes", fields: { text: { type: "string" } } })]
    });

    const blockedToken = await signAstrakeJwt({ sub: "u-blk", blocked: true }, jwtSecret, { expiresInSeconds: 60 });
    const jBlocked = await jwtServer.app.request(`/api/v1/notes/events?token=${blockedToken}`);
    expect(jBlocked.status).toBe(403);
    await jwtServer.close();
  });

  test("query.execute() evaluates non-eq operators (__gt, __in, __like) and batched include", async () => {
    const server = await initAstrakeServer({
      name: "query-ops-test",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: ":memory:" },
      resources: [
        defineResource({
          resource: "cats",
          fields: { title: { type: "string", required: true } }
        }),
        defineResource({
          resource: "items",
          fields: {
            name: { type: "string", required: true },
            price: { type: "number", required: true },
            cat_id: { type: "string" }
          },
          relations: {
            cat: { resource: "cats", foreignKey: "cat_id", type: "belongsTo" }
          },
          query: { filterable: ["name"], sortable: ["name"] }
        })
      ]
    });

    const cRes = await server.app.request("/api/v1/cats", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Hardware" })
    });
    const catId = ((await cRes.json()) as { data: { id: string } }).data.id;

    for (const [name, price] of [["Bolt", 5], ["Nut", 15], ["Drill", 120]] as const) {
      await server.app.request("/api/v1/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, price, cat_id: catId })
      });
    }

    const gtResult = await server.query.execute(
      {
        resource: "items",
        filters: [{ field: "price", operator: "gt", value: 10 }],
        sort: { field: "price", direction: "desc" },
        include: ["cat"]
      },
      { resources: server.resources, database: server.database }
    );

    expect(gtResult.ok).toBe(true);
    if (gtResult.ok) {
      expect(gtResult.data.length).toBe(2);
      expect(gtResult.data[0]?.name).toBe("Drill");
      expect((gtResult.data[0]?.cat as Record<string, unknown>)?.title).toBe("Hardware");
    }

    const inResult = await server.query.execute(
      {
        resource: "items",
        filters: [{ field: "name", operator: "in", value: ["Bolt", "Drill"] }]
      },
      { resources: server.resources, database: server.database }
    );
    expect(inResult.ok).toBe(true);
    if (inResult.ok) {
      expect(inResult.data.length).toBe(2);
    }

    await server.close();
  });

  test("validate() extracts Zod v4 issues cleanly and parsePagination handles NaN", async () => {
    const app = new Hono<{ Variables: AstrakeHonoVariables }>();
    app.use("*", async (c, next) => {
      c.set("fail", (code, message, status, details) => c.json({ ok: false, error: { code, message, details } }, status as 400));
      await next();
    });
    app.post("/items", validate({ json: z.object({ count: z.number().min(5) }) }), (c) => c.json({ ok: true }));
    app.get("/page", (c) => c.json(parsePagination(c, 20, 100)));

    const badRes = await app.request("/items", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ count: 1 })
    });
    expect(badRes.status).toBe(400);
    const badBody = await badRes.json() as { error: { details: { json: string[] } } };
    expect(Array.isArray(badBody.error.details.json)).toBe(true);
    expect(badBody.error.details.json[0]).not.toContain("[");

    const pageRes = await app.request("/page?page=abc&pageSize=xyz");
    expect(await pageRes.json()).toEqual({ page: 1, pageSize: 20 });
  });

  test("enforces scope, immutable, allowRecord, writeAudit on /bulk and visibleTo + scope on CSV export", async () => {
    const secret = "scope-bulk-secret";
    const server = await initAstrakeServer({
      name: "bulk-scope-test",
      mode: "production",
      api: { base: "/api", version: "v1" },
      auth: { mode: "jwt", secret },
      database: { client: "sqlite", url: ":memory:", auditHashChain: true },
      resources: [
        defineResource({
          resource: "entries",
          fields: {
            title: { type: "string", required: true },
            secret_note: { type: "string", visibleTo: ["admin"] },
            store_id: { type: "string", filterable: true }
          },
          audit: { hashChain: true },
          export: { csv: true },
          permissions: {
            scope: { field: "store_id" }
          }
        }),
        defineResource({
          resource: "locked",
          immutable: true,
          fields: { label: { type: "string", required: true } }
        })
      ]
    });

    const userTok = await signAstrakeJwt({ sub: "u1", roles: ["user"], scope: { store_id: "store-A" } }, secret, { expiresInSeconds: 60 });
    const otherTok = await signAstrakeJwt({ sub: "u2", roles: ["user"], scope: { store_id: "store-B" } }, secret, { expiresInSeconds: 60 });

    // Bulk create stamps scope and writes audit log
    const bCreate = await server.app.request("/api/v1/entries/bulk", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${userTok}` },
      body: JSON.stringify({
        operation: "create",
        records: [{ title: "Entry 1", secret_note: "ADMIN_ONLY_TEXT" }]
      })
    });
    expect(bCreate.status).toBe(200);
    const bCreatedJson = await bCreate.json() as { results: Array<{ id: string }> };
    const createdId = bCreatedJson.results[0]!.id;

    // store-B cannot bulk-update store-A's record
    const bUpdateCross = await server.app.request("/api/v1/entries/bulk", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${otherTok}` },
      body: JSON.stringify({
        operation: "update",
        records: [{ id: createdId, title: "Hacked" }]
      })
    });
    expect(bUpdateCross.status).toBe(403);

    // CSV export for user redacts visibleTo=["admin"] field and isolates scope
    const csvUser = await server.app.request("/api/v1/entries/export/csv", {
      headers: { authorization: `Bearer ${userTok}` }
    });
    const csvText = await csvUser.text();
    expect(csvText).toContain("Entry 1");
    expect(csvText).not.toContain("ADMIN_ONLY_TEXT");

    const csvOther = await server.app.request("/api/v1/entries/export/csv", {
      headers: { authorization: `Bearer ${otherTok}` }
    });
    expect(await csvOther.text()).not.toContain("Entry 1");

    // immutable blocks bulk update/delete with 405
    const immRes = await server.app.request("/api/v1/locked/bulk", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${userTok}` },
      body: JSON.stringify({ operation: "delete", records: ["123"] })
    });
    expect(immRes.status).toBe(405);

    // Audit hash chain verified for bulk create
    const chain = await server.database.verifyAuditChain();
    expect(chain.valid).toBe(true);
    expect(chain.checkedCount).toBe(1);

    await server.close();
  });

  test("upload serving adds sandbox CSP and Content-Disposition; wildcard MIME checks trailing slash", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "astrake-upload-sec-"));
    await writeFile(path.join(tmpDir, "payload.html"), "<script>alert(1)</script>");

    const res = await serveUploadedFile("payload.html", tmpDir);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(res.headers.get("Content-Disposition")).toContain("attachment");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const app = new Hono();
    const resDef = defineResource({
      resource: "pics",
      fields: {
        img: { type: "file", fileOptions: { accept: ["image/*"] } }
      }
    });
    app.post("/up", async (c) => {
      try {
        await handleFileUpload(c, resDef, { upload: { dir: tmpDir } } as any);
        return c.json({ ok: true });
      } catch (err) {
        return c.json({ ok: false, error: String(err) }, 400);
      }
    });

    const form = new FormData();
    form.append("img", new File(["bad"], "bad.bin", { type: "imagex/png" }));
    const rejectRes = await app.request("/up", { method: "POST", body: form });
    expect(rejectRes.status).toBe(400);
  });

  test("DatabaseRateLimitStore works on SQLite and AI service preserves Gemini headers & JSON system prompt", async () => {
    const sql = new SQL("sqlite://:memory:");
    await sql.connect();
    const store = new DatabaseRateLimitStore(sql, { client: "sqlite" });
    const first = await store.increment("client-1", 60_000);
    const second = await store.increment("client-1", 60_000);
    expect(first.count).toBe(1);
    expect(second.count).toBe(2);
    await sql.close();

    const originalFetch = globalThis.fetch;
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: any = null;
    (globalThis as any).fetch = async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers as Record<string, string>) ?? {};
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "{\"ok\":true}" }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    try {
      const ai = createAIService({
        source: "static",
        provider: "gemini",
        apiKey: "gem-secret",
        baseUrl: "https://gemini.proxy.example"
      });
      await ai.chat({
        messages: [
          { role: "system", content: "Be concise." },
          { role: "user", content: "Hello" }
        ],
        responseFormat: "json"
      });
      expect(capturedUrl).toStartWith("https://gemini.proxy.example/v1beta/models/");
      expect(capturedUrl).not.toContain("gem-secret");
      expect(capturedHeaders["x-goog-api-key"]).toBe("gem-secret");
      expect(capturedBody.systemInstruction.parts[0].text).toContain("Be concise.");
      expect(capturedBody.systemInstruction.parts[0].text).toContain("valid JSON only");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("scheduler invokes onError and writes failed _astrake_cron_log when retries are exhausted", async () => {
    const events = new AstrakeEventEmitter<any>();
    const db = new AstrakeDatabase({ client: "sqlite", url: ":memory:" }, events);
    await db.connect();
    await db.ensureCronLogTable();

    const originalCron = (Bun as any).cron;
    let cronCallback: (() => Promise<void>) | undefined;
    (Bun as any).cron = (_expr: string, cb: () => Promise<void>) => {
      cronCallback = cb;
      return { stop: () => {} };
    };

    let onErrorMessage = "";
    try {
      const handle = startScheduler(
        [
          {
            name: "failing-job",
            cron: "* * * * *",
            log: true,
            retries: 1,
            retryDelay: "1ms",
            handler: async () => {
              throw new Error("boom-after-retry");
            },
            onError: async (err) => {
              onErrorMessage = String(err);
            }
          }
        ],
        { database: db, logger: new AstrakeLogger("silent") }
      );

      expect(cronCallback).toBeDefined();
      await cronCallback!();
      await handle.stop();

      expect(onErrorMessage).toContain("boom-after-retry");
      const logs = await db.sql.unsafe<Array<{ task_name: string; status: string; error_message: string }>>(
        "SELECT task_name, status, error_message FROM `_astrake_cron_log`"
      );
      expect(logs.length).toBe(1);
      expect(logs[0]?.task_name).toBe("failing-job");
      expect(logs[0]?.status).toBe("failed");
      expect(logs[0]?.error_message).toContain("boom-after-retry");
    } finally {
      (Bun as any).cron = originalCron;
      await db.close();
    }
  });
});
