import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import {
  initAstrakeServer,
  defineResource,
  signAstrakeJwt,
  verifyJwtToken,
  rotateAstrakeTokens,
  AstrakeHttpError,
  AstrakeDatabase,
  AstrakeEventEmitter,
  AstrakeLogger,
  AstrakeRealtimeHub,
  exportToCsv,
  rateLimit,
  MemoryRateLimitStore,
  MemoryIdempotencyStore,
  idempotency,
  parseCronExpression,
  getZonedCronParts,
  matchesCronParts,
  startScheduler,
  createModuleContext,
  type AstrakeHonoVariables
} from "../src/index";

const SECRET_32 = "0123456789abcdef0123456789abcdef";

describe("v1.0.2 Upstream Hardening & Bugfix Suite", () => {
  test("BUG-01: PATCH preserves omitted fields with static and function defaults; POST applies them", async () => {
    let seq = 0;
    const server = await initAstrakeServer({
      name: "bug01-test",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: ":memory:" },
      resources: [
        defineResource({
          resource: "users",
          fields: {
            name: { type: "string", required: true },
            status: { type: "string", default: "active" },
            failed_login_count: { type: "number", default: 0 },
            force_password_reset: { type: "boolean", default: false },
            ref_code: { type: "string", default: () => `USR-${++seq}` }
          }
        })
      ]
    });

    const createRes = await server.app.request("/api/v1/users", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Jane",
        status: "locked",
        failed_login_count: 5,
        force_password_reset: true
      })
    });
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as { data: Record<string, unknown> }).data;
    expect(created.ref_code).toBe("USR-1");
    expect(created.status).toBe("locked");
    expect(created.failed_login_count).toBe(5);
    expect(created.force_password_reset).toBe(true);

    const patchRes = await server.app.request(`/api/v1/users/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Jane Doe" })
    });
    expect(patchRes.status).toBe(200);
    const patched = ((await patchRes.json()) as { data: Record<string, unknown> }).data;
    expect(patched.name).toBe("Jane Doe");
    expect(patched.status).toBe("locked");
    expect(patched.failed_login_count).toBe(5);
    expect(patched.force_password_reset).toBe(true);
    expect(patched.ref_code).toBe("USR-1");

    await server.close();
  });

  test("BUG-02: Transactional HookContext rolls back parent, child SQL, and audit; supports state, existing, onCommit & 1-arg compat", async () => {
    let commitLog: string[] = [];
    let compatSeenRecordId: string | undefined;

    const server = await initAstrakeServer({
      name: "bug02-test",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: ":memory:" },
      resources: [
        defineResource({
          resource: "orders",
          audit: true,
          fields: {
            code: { type: "string", required: true },
            status: { type: "string", default: "pending" },
            should_fail_after: { type: "boolean", default: false }
          },
          hooks: {
            async beforeCreate(ctx) {
              expect(ctx.operation).toBe("create");
              expect(ctx.tx).toBeDefined();
              expect(ctx.services?.logger).toBeDefined();
              ctx.state.trace = "from-before-create";
              ctx.onCommit(() => {
                commitLog.push(`create:${ctx.result?.id}`);
              });
              return ctx.input;
            },
            async afterCreate(record, ctx) {
              await ctx!.database.sql.unsafe(
                `INSERT INTO "order_items_child" ("id", "order_id") VALUES ('${crypto.randomUUID()}', '${String(record.id)}')`
              );
              expect(ctx?.state.trace).toBe("from-before-create");
              expect(ctx?.result?.id).toBe(record.id);
              if (record.should_fail_after) {
                throw new AstrakeHttpError(409, "STOCK_UNAVAILABLE", "Insufficient stock");
              }
            },
            async beforeUpdate(ctx) {
              expect(ctx.operation).toBe("update");
              expect(ctx.existing).toBeDefined();
              expect(ctx.existing?.status).toBe("pending");
              ctx.state.prevStatus = ctx.existing?.status;
              ctx.onCommit(() => {
                commitLog.push(`update:${ctx.id}`);
              });
              return ctx.input;
            },
            async afterUpdate(record, ctx) {
              expect(ctx?.state.prevStatus).toBe("pending");
              expect(ctx?.existing?.status).toBe("pending");
              expect(ctx?.result?.status).toBe(record.status);
              if (record.should_fail_after) {
                throw new Error("boom-update");
              }
            }
          }
        }),
        defineResource({
          resource: "compat_items",
          fields: { title: { type: "string", required: true } },
          hooks: {
            afterCreate(record) {
              compatSeenRecordId = String(record.id);
            }
          }
        })
      ]
    });

    await server.database.sql.unsafe(`CREATE TABLE "order_items_child" ("id" TEXT PRIMARY KEY, "order_id" TEXT NOT NULL)`);

    // 1. Failing afterCreate rolls back parent, child SQL, audit log, and skips onCommit
    const failCreate = await server.app.request("/api/v1/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "ORD-FAIL", should_fail_after: true })
    });
    expect(failCreate.status).toBe(409);
    expect(commitLog).toHaveLength(0);
    expect(await server.database.sql.unsafe(`SELECT * FROM "orders"`)).toHaveLength(0);
    expect(await server.database.sql.unsafe(`SELECT * FROM "order_items_child"`)).toHaveLength(0);
    expect(await server.database.sql.unsafe(`SELECT * FROM "_audit_logs"`)).toHaveLength(0);

    // 2. Successful create commits all & runs onCommit once
    const okCreate = await server.app.request("/api/v1/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "ORD-OK", should_fail_after: false })
    });
    expect(okCreate.status).toBe(201);
    const createdId = ((await okCreate.json()) as { data: { id: string } }).data.id;
    expect(commitLog).toEqual([`create:${createdId}`]);
    expect(await server.database.sql.unsafe(`SELECT * FROM "order_items_child"`)).toHaveLength(1);

    // 3. Failing afterUpdate rolls back update & skips onCommit
    const failUpdate = await server.app.request(`/api/v1/orders/${createdId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "passed", should_fail_after: true })
    });
    expect(failUpdate.status).toBe(500);
    expect(commitLog).toEqual([`create:${createdId}`]);
    const stillPending = await server.database.sql.unsafe<Array<{ status: string }>>(
      `SELECT "status" FROM "orders" WHERE "id" = '${createdId}'`
    );
    expect(stillPending[0]?.status).toBe("pending");

    // 4. Successful update commits & runs onCommit
    const okUpdate = await server.app.request(`/api/v1/orders/${createdId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "passed", should_fail_after: false })
    });
    expect(okUpdate.status).toBe(200);
    expect(commitLog).toEqual([`create:${createdId}`, `update:${createdId}`]);

    // 5. Legacy 1-arg afterCreate(record) compatibility
    const compatRes = await server.app.request("/api/v1/compat_items", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "compat" })
    });
    expect(compatRes.status).toBe(201);
    expect(compatSeenRecordId).toBeDefined();

    await server.close();
  });

  test("BUG-03 & EXTRA-02: /bulk honors bulk:false, maxBatchSize, PATCH-only permission, beforeDelete, invalid op, and full records", async () => {
    const deletedIdsInHook: string[] = [];
    const seenMethods: string[] = [];

    const server = await initAstrakeServer({
      name: "bug03-test",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: ":memory:", auditHashChain: true },
      resources: [
        defineResource({
          resource: "nobulk",
          bulk: false,
          fields: { name: { type: "string", required: true } }
        }),
        defineResource({
          resource: "patch_bulk",
          updateMethod: "patch",
          audit: { hashChain: true },
          bulk: { transactional: true, maxBatchSize: 2 },
          fields: { name: { type: "string", required: true } },
          permissions: {
            allow: (_auth, method) => {
              seenMethods.push(method);
              return method !== "PUT";
            }
          },
          hooks: {
            beforeDelete(ctx) {
              if (ctx.id) deletedIdsInHook.push(ctx.id);
            }
          }
        })
      ]
    });

    // bulk: false not mounted
    const disabledRes = await server.app.request("/api/v1/nobulk/bulk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "create", records: [{ name: "x" }] })
    });
    expect(disabledRes.status).toBe(404);

    // Invalid operation rejected with 400 (never falls through to createBulk)
    const badOp = await server.app.request("/api/v1/patch_bulk/bulk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "drop_table", records: [{ name: "x" }] })
    });
    expect(badOp.status).toBe(400);

    // maxBatchSize enforced
    const tooMany = await server.app.request("/api/v1/patch_bulk/bulk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "create", records: [{ name: "a" }, { name: "b" }, { name: "c" }] })
    });
    expect(tooMany.status).toBe(400);

    // Bulk create 2
    const cRes = await server.app.request("/api/v1/patch_bulk/bulk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "create", records: [{ name: "A" }, { name: "B" }] })
    });
    expect(cRes.status).toBe(200);
    const cJson = (await cRes.json()) as { results: Array<{ id: string; data: Record<string, unknown> }> };
    const id1 = cJson.results[0]!.id;
    const id2 = cJson.results[1]!.id;

    // Bulk update maps to PATCH for updateMethod: "patch" and returns full updated records
    const uRes = await server.app.request("/api/v1/patch_bulk/bulk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "update", records: [{ id: id1, name: "A2" }, { id: id2, name: "B2" }] })
    });
    expect(uRes.status).toBe(200);
    expect(seenMethods).toContain("PATCH");
    const uJson = (await uRes.json()) as { results: Array<{ data: { name: string } }> };
    expect(uJson.results[0]?.data.name).toBe("A2");
    expect(uJson.results[1]?.data.name).toBe("B2");

    // Bulk delete invokes beforeDelete
    const dRes = await server.app.request("/api/v1/patch_bulk/bulk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "delete", records: [id1, id2] })
    });
    expect(dRes.status).toBe(200);
    expect(deletedIdsInHook).toEqual([id1, id2]);

    // Sequential bulk audit hash chain integrity (create + update + delete = 6 rows)
    const chain = await server.database.verifyAuditChain();
    expect(chain.valid).toBe(true);
    expect(chain.checkedCount).toBe(6);

    await server.close();
  });

  test("BUG-04 & EXTRA-08: WS blocks client rebroadcast by default; realtime strips hidden/writeOnly/visibleTo & handles dead sockets", async () => {
    const server = await initAstrakeServer({
      name: "bug04-test",
      mode: "production",
      api: { base: "/api", version: "v1" },
      auth: { mode: "jwt", secret: SECRET_32 },
      database: { client: "sqlite", url: ":memory:" },
      realtime: { enabled: true, heartbeatIntervalMs: 0 },
      resources: [
        defineResource({
          resource: "deals",
          fields: {
            title: { type: "string", required: true },
            secret_pin: { type: "string", writeOnly: true },
            internal_flag: { type: "string", hidden: true },
            margin: { type: "number", visibleTo: ["admin"] }
          }
        })
      ]
    });

    const viewerTok = await signAstrakeJwt({ sub: "v1", roles: ["viewer"] }, SECRET_32, { expiresInSeconds: 60 });
    const adminTok = await signAstrakeJwt({ sub: "a1", roles: ["admin"] }, SECRET_32, { expiresInSeconds: 60 });

    const httpServer = Bun.serve({ port: 0, fetch: server.fetch, websocket: server.websocket });
    try {
      // Connect viewer WS and send forged message -> must NOT rebroadcast
      let forgedSeen = false;
      const ws = new WebSocket(`ws://127.0.0.1:${httpServer.port}/api/v1/deals/ws`, [viewerTok]);
      await new Promise<void>((resolve) => {
        ws.addEventListener("message", (ev) => {
          const text = String(ev.data);
          if (text.includes("forged")) forgedSeen = true;
          if (text.includes("ready")) resolve();
        });
      });
      ws.send(JSON.stringify({ forged: true }));
      await Bun.sleep(60);
      expect(forgedSeen).toBe(false);
      ws.close();

      // Open two SSE streams (viewer vs admin) via tickets
      const tViewerRes = await fetch(`http://127.0.0.1:${httpServer.port}/__astrake/realtime/ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${viewerTok}` }
      });
      const viewerTicket = ((await tViewerRes.json()) as { data: { ticket: string } }).data.ticket;

      const tAdminRes = await fetch(`http://127.0.0.1:${httpServer.port}/__astrake/realtime/ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminTok}` }
      });
      const adminTicket = ((await tAdminRes.json()) as { data: { ticket: string } }).data.ticket;

      const sseViewer = await fetch(`http://127.0.0.1:${httpServer.port}/api/v1/deals/events?ticket=${viewerTicket}`);
      const sseAdmin = await fetch(`http://127.0.0.1:${httpServer.port}/api/v1/deals/events?ticket=${adminTicket}`);
      const rViewer = sseViewer.body!.getReader();
      const rAdmin = sseAdmin.body!.getReader();
      await rViewer.read(); // ready
      await rAdmin.read();  // ready

      await fetch(`http://127.0.0.1:${httpServer.port}/api/v1/deals`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({ title: "Gold Deal", secret_pin: "9999", internal_flag: "TOP_SECRET", margin: 42 })
      });

      const vText = new TextDecoder().decode((await rViewer.read()).value);
      const aText = new TextDecoder().decode((await rAdmin.read()).value);

      expect(vText).toContain("Gold Deal");
      expect(vText).not.toContain("9999");
      expect(vText).not.toContain("TOP_SECRET");
      expect(vText).not.toContain("margin");

      expect(aText).toContain("Gold Deal");
      expect(aText).toContain("margin");
      expect(aText).not.toContain("9999");
      expect(aText).not.toContain("TOP_SECRET");

      await rViewer.cancel();
      await rAdmin.cancel();
    } finally {
      httpServer.stop(true);
      await server.close();
    }

    // Dead socket does not abort broadcast to healthy socket
    const hub = new AstrakeRealtimeHub(undefined, { heartbeatIntervalMs: 0 });
    const received: string[] = [];
    hub.attachSocket("room", {
      send() {
        throw new Error("socket closed");
      },
      close() {}
    });
    hub.attachSocket("room", {
      send(data) {
        received.push(data);
      },
      close() {}
    });
    hub.publish({ resource: "room", action: "created", record: { id: "1" } });
    expect(received.length).toBe(1);
    hub.close();
  });

  test("BUG-05 & EXTRA-03: writeOnly & encrypted fields redact responses/CSV/audit, encrypt at rest, and fail fast on weak key", async () => {
    await expect(
      initAstrakeServer({
        name: "weak-key",
        mode: "development",
        api: { base: "/api", version: "v1" },
        auth: { mode: "disabled" },
        database: { client: "sqlite", url: ":memory:" },
        encryption: { key: "too-short" },
        resources: [defineResource({ resource: "vault", fields: { api_key: { type: "string", encrypted: true } } })]
      })
    ).rejects.toThrow(/32 bytes/);

    const server = await initAstrakeServer({
      name: "bug05-test",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: ":memory:" },
      encryption: { key: SECRET_32 },
      resources: [
        defineResource({
          resource: "secrets",
          audit: true,
          export: { csv: true },
          fields: {
            label: { type: "string", required: true },
            pin: { type: "string", writeOnly: true },
            api_key: { type: "string", encrypted: true }
          }
        })
      ]
    });

    const postRes = await server.app.request("/api/v1/secrets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "Gateway", pin: "1234", api_key: "sk-live-secret" })
    });
    expect(postRes.status).toBe(201);
    const created = ((await postRes.json()) as { data: Record<string, unknown> }).data;
    expect(created.label).toBe("Gateway");
    expect(created.pin).toBeUndefined();
    expect(created.api_key).toBeUndefined();

    // Update must also not leak writeOnly/encrypted fields (EXTRA-03)
    const patchRes = await server.app.request(`/api/v1/secrets/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "Gateway v2", pin: "5678", api_key: "sk-live-secret-2" })
    });
    expect(patchRes.status).toBe(200);
    const updated = ((await patchRes.json()) as { data: Record<string, unknown> }).data;
    expect(updated.label).toBe("Gateway v2");
    expect(updated.pin).toBeUndefined();
    expect(updated.api_key).toBeUndefined();

    // DB stores enc:v1: ciphertext and decryptField recovers plaintext
    const rawRows = await server.database.sql.unsafe<Array<{ pin: string; api_key: string }>>(
      `SELECT "pin", "api_key" FROM "secrets" WHERE "id" = '${String(created.id)}'`
    );
    expect(rawRows[0]?.pin).toBe("5678");
    expect(rawRows[0]?.api_key).toStartWith("enc:v1:");
    expect(server.database.decryptField(rawRows[0]!.api_key)).toBe("sk-live-secret-2");

    // GET & CSV omit writeOnly/encrypted
    const getRes = await server.app.request(`/api/v1/secrets/${created.id}`);
    const fetched = ((await getRes.json()) as { data: Record<string, unknown> }).data;
    expect(fetched.pin).toBeUndefined();
    expect(fetched.api_key).toBeUndefined();

    const csvRes = await server.app.request("/api/v1/secrets/export/csv");
    const csvText = await csvRes.text();
    expect(csvText).toContain("Gateway v2");
    expect(csvText).not.toContain("5678");
    expect(csvText).not.toContain("sk-live-secret");

    // Audit log redacts writeOnly/encrypted as "[REDACTED]"
    const logs = await server.database.sql.unsafe<Array<{ new_value: string }>>(
      `SELECT "new_value" FROM "_audit_logs" ORDER BY "id" ASC`
    );
    expect(logs.length).toBe(2);
    const createAudit = JSON.parse(logs[0]!.new_value) as Record<string, unknown>;
    expect(createAudit.pin).toBe("[REDACTED]");
    expect(createAudit.api_key).toBe("[REDACTED]");

    await server.close();
  });

  test("BUG-06: Scheduler receives email/ai/events/config and matches IANA timezone crons", async () => {
    const events = new AstrakeEventEmitter<any>();
    const db = new AstrakeDatabase({ client: "sqlite", url: ":memory:" }, events);
    await db.connect();

    const fakeEmail = { send: async () => {}, test: async () => ({ ok: true }) };
    let receivedEmail = false;

    const originalCron = (Bun as unknown as Record<string, unknown>).cron;
    let capturedCb: (() => Promise<void>) | undefined;
    (Bun as unknown as Record<string, unknown>).cron = (_expr: string, cb: () => Promise<void>) => {
      capturedCb = cb;
      return { stop: () => {} };
    };

    try {
      const handle = startScheduler(
        [
          {
            name: "email-job",
            cron: "0 9 * * *",
            handler: async (ctx) => {
              receivedEmail = ctx.email === fakeEmail && Boolean(ctx.events);
            }
          }
        ],
        { database: db, logger: new AstrakeLogger("silent"), email: fakeEmail, events }
      );
      await capturedCb?.();
      expect(receivedEmail).toBe(true);
      await handle.stop();
    } finally {
      (Bun as unknown as Record<string, unknown>).cron = originalCron;
    }

    // Timezone cron evaluation: 03:30 UTC == 09:00 Asia/Kolkata (IST +05:30)
    const istParts = getZonedCronParts(new Date("2026-06-15T03:30:00Z"), "Asia/Kolkata");
    expect(istParts.hour).toBe(9);
    expect(istParts.minute).toBe(0);
    const parsed = parseCronExpression("0 9 * * *");
    expect(matchesCronParts(parsed, istParts)).toBe(true);
    expect(matchesCronParts(parsed, getZonedCronParts(new Date("2026-06-15T03:30:00Z"), "UTC"))).toBe(false);

    // Invalid timezone fails fast at config load
    await expect(
      initAstrakeServer({
        name: "bad-tz",
        mode: "development",
        api: { base: "/api", version: "v1" },
        auth: { mode: "disabled" },
        database: { client: "sqlite", url: ":memory:" },
        scheduleOptions: { timezone: "Mars/Olympus_Mons" }
      })
    ).rejects.toThrow(/timezone/i);

    await db.close();
  });

  test("BUG-07 & EXTRA-01: Upload auth, public override, blocked extensions, size cap, and multipart POST + PATCH persistence", async () => {
    const uploadDir = await mkdtemp(path.join(os.tmpdir(), "astrake-bug07-"));
    const server = await initAstrakeServer({
      name: "bug07-test",
      mode: "production",
      api: { base: "/api", version: "v1" },
      auth: { mode: "jwt", secret: SECRET_32 },
      database: { client: "sqlite", url: ":memory:" },
      upload: {
        dir: uploadDir,
        defaultMaxSize: "1KB"
      },
      resources: [
        defineResource({
          resource: "docs",
          fields: {
            title: { type: "string", required: true },
            attachment: { type: "file", fileOptions: { accept: ["image/*", ".txt"] } },
            logo: { type: "file", fileOptions: { accept: ["image/*"], public: true } },
            gallery: { type: "file[]", fileOptions: { accept: [".txt"], maxCount: 2 } }
          }
        })
      ]
    });

    const token = await signAstrakeJwt({ sub: "u1" }, SECRET_32, { expiresInSeconds: 60 });

    // Reject disallowed extension (.html)
    const htmlForm = new FormData();
    htmlForm.append("title", "Bad");
    htmlForm.append("attachment", new File(["<script>"], "evil.html", { type: "text/html" }));
    const badExtRes = await server.app.request("/api/v1/docs", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: htmlForm
    });
    expect(badExtRes.status).toBe(400);

    // Reject oversized file (> 1KB defaultMaxSize)
    const bigForm = new FormData();
    bigForm.append("title", "Big");
    bigForm.append("attachment", new File([new Uint8Array(2048)], "note.txt", { type: "text/plain" }));
    const bigRes = await server.app.request("/api/v1/docs", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: bigForm
    });
    expect(bigRes.status).toBe(413);

    // Valid multipart POST persists file + file[] + public logo URLs
    const okForm = new FormData();
    okForm.append("title", "Valid Doc");
    okForm.append("attachment", new File(["hello"], "hello.txt", { type: "text/plain" }));
    okForm.append("logo", new File(["png"], "logo.png", { type: "image/png" }));
    okForm.append("gallery", new File(["g1"], "g1.txt", { type: "text/plain" }));
    okForm.append("gallery", new File(["g2"], "g2.txt", { type: "text/plain" }));
    const okPost = await server.app.request("/api/v1/docs", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: okForm
    });
    expect(okPost.status).toBe(201);
    const created = ((await okPost.json()) as { data: { id: string; attachment: string; logo: string; gallery: string[] } }).data;
    expect(created.attachment).toStartWith("/__astrake/uploads/");
    expect(created.logo).toStartWith("/__astrake/uploads/pub_");
    expect(created.gallery).toHaveLength(2);

    // Protected file requires auth (401 without JWT, 200 with JWT)
    const unauthServe = await server.app.request(created.attachment);
    expect(unauthServe.status).toBe(401);

    const authServe = await server.app.request(created.attachment, {
      headers: { authorization: `Bearer ${token}` }
    });
    expect(authServe.status).toBe(200);
    expect(authServe.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(authServe.headers.get("Content-Disposition")).toContain("attachment");

    // Public logo (fileOptions.public: true) serves without auth
    const pubServe = await server.app.request(created.logo);
    expect(pubServe.status).toBe(200);

    // Multipart PATCH updates file field cleanly
    const patchForm = new FormData();
    patchForm.append("attachment", new File(["updated"], "hello2.txt", { type: "text/plain" }));
    const patchRes = await server.app.request(`/api/v1/docs/${created.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}` },
      body: patchForm
    });
    expect(patchRes.status).toBe(200);
    const patched = ((await patchRes.json()) as { data: { attachment: string } }).data;
    expect(patched.attachment).not.toBe(created.attachment);

    await server.close();
  });

  test("BUG-08: Typed/duck-typed 4xx errors, production 500 sanitization, immutability triggers & concurrent SQLite hash chain", async () => {
    const server = await initAstrakeServer({
      name: "bug08-test",
      mode: "production",
      api: { base: "/api", version: "v1" },
      auth: { mode: "static", token: "sec" },
      database: { client: "sqlite", url: ":memory:", auditHashChain: true, auditImmutable: true },
      resources: [
        defineResource({
          resource: "wf",
          audit: { hashChain: true },
          fields: { mode: { type: "string", required: true } },
          hooks: {
            beforeCreate(ctx) {
              if (ctx.input.mode === "http403") throw new AstrakeHttpError(403, "WF_DENIED", "Blocked by workflow");
              if (ctx.input.mode === "duck422") {
                const err = new Error("Unprocessable") as Error & { status: number; code: string };
                err.status = 422;
                err.code = "UNPROCESSABLE";
                throw err;
              }
              if (ctx.input.mode === "crash500") {
                throw new Error("SQLITE_CONSTRAINT SELECT secret FROM internal_table");
              }
              return ctx.input;
            }
          }
        })
      ]
    });

    const headers = { "content-type": "application/json", authorization: "Bearer sec" };

    const r403 = await server.app.request("/api/v1/wf", { method: "POST", headers, body: JSON.stringify({ mode: "http403" }) });
    expect(r403.status).toBe(403);
    expect(((await r403.json()) as { code: string }).code).toBe("WF_DENIED");

    const r422 = await server.app.request("/api/v1/wf", { method: "POST", headers, body: JSON.stringify({ mode: "duck422" }) });
    expect(r422.status).toBe(422);

    const r500 = await server.app.request("/api/v1/wf", { method: "POST", headers, body: JSON.stringify({ mode: "crash500" }) });
    expect(r500.status).toBe(500);
    const body500 = await r500.text();
    expect(body500).not.toContain("SQLITE_CONSTRAINT");
    expect(body500).not.toContain("internal_table");

    // 20 concurrent audited writes produce valid unbroken SHA-256 chain
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        server.app.request("/api/v1/wf", { method: "POST", headers, body: JSON.stringify({ mode: `ok-${i}` }) })
      )
    );
    const chain = await server.database.verifyAuditChain();
    expect(chain.valid).toBe(true);
    expect(chain.checkedCount).toBe(20);

    // Immutability triggers block UPDATE and DELETE on _audit_logs
    try {
      let updateErr: unknown;
      try {
        await server.database.sql.unsafe(`UPDATE "_audit_logs" SET "new_value" = '{"mode":"tampered"}'`);
      } catch (err) {
        updateErr = err;
      }
      expect(updateErr).toBeDefined();
      expect(String(updateErr)).toMatch(/immutable/i);

      let deleteErr: unknown;
      try {
        await server.database.sql.unsafe(`DELETE FROM "_audit_logs"`);
      } catch (err) {
        deleteErr = err;
      }
      expect(deleteErr).toBeDefined();
      expect(String(deleteErr)).toMatch(/immutable/i);
    } finally {
      await server.close();
    }
  });

  test("BUG-09, EXTRA-08, EXTRA-09: Safe real-IP rateLimit, bounded memory stores, and per-resource rateLimit opt-in", async () => {
    const server = await initAstrakeServer({
      name: "bug09-test",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      server: { trustProxy: false },
      database: { client: "sqlite", url: ":memory:" },
      rateLimit: { enabled: false, max: 100, windowMs: 60_000 },
      resources: [
        defineResource({
          resource: "login_probe",
          fields: { email: { type: "string", required: true } },
          rateLimit: { max: 2, windowMs: 60_000 }
        })
      ]
    });

    const fakeServer = { requestIP: () => ({ address: "198.51.100.10", family: "IPv4" as const, port: 1234 }) };

    // Spoofing x-forwarded-for cannot bypass rate limit when trustProxy: false
    const makeReq = (spoofIp: string) =>
      server.fetch(
        new Request("http://localhost/api/v1/login_probe", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": spoofIp },
          body: JSON.stringify({ email: "a@b.com" })
        }),
        fakeServer as never
      );

    expect((await makeReq("1.1.1.1")).status).toBe(201);
    expect((await makeReq("2.2.2.2")).status).toBe(201);
    expect((await makeReq("3.3.3.3")).status).toBe(429);

    // trustProxy: true honors x-forwarded-for
    const appTrusted = new Hono();
    appTrusted.use("*", rateLimit({ limit: 1, windowMs: 60_000, trustProxy: true }));
    appTrusted.get("/ping", (c) => c.text("ok"));
    expect((await appTrusted.request("/ping", { headers: { "x-forwarded-for": "10.1.1.1" } })).status).toBe(200);
    expect((await appTrusted.request("/ping", { headers: { "x-forwarded-for": "10.1.1.2" } })).status).toBe(200);
    expect((await appTrusted.request("/ping", { headers: { "x-forwarded-for": "10.1.1.1" } })).status).toBe(429);

    // Bounded MemoryRateLimitStore and MemoryIdempotencyStore
    const rlStore = new MemoryRateLimitStore({ maxEntries: 3 });
    for (let i = 0; i < 5; i++) await rlStore.increment(`k-${i}`, 60_000);
    // k-0 was evicted so incrementing k-0 resets count to 1
    expect((await rlStore.increment("k-0", 60_000)).count).toBe(1);

    const idemStore = new MemoryIdempotencyStore({ maxEntries: 2 });
    const appIdem = new Hono();
    appIdem.use("*", idempotency({ store: idemStore }));
    appIdem.post("/pay", (c) => c.json({ ok: true }));
    for (let i = 0; i < 4; i++) {
      await appIdem.request("/pay", {
        method: "POST",
        headers: { "idempotency-key": `key-${i}`, "content-type": "application/json" },
        body: "{}"
      });
    }
    expect(await idemStore.get("anon:key-0")).toBeNull();

    await server.close();
  });

  test("BUG-10: createOnly rejects updates with 400, decimal preserves precision, and diffResources detects drift", async () => {
    const server = await initAstrakeServer({
      name: "bug10-test",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { client: "sqlite", url: ":memory:" },
      resources: [
        defineResource({
          resource: "invoices",
          fields: {
            channel: { type: "string", required: true, createOnly: true },
            store_id: { type: "string", immutable: true },
            amount: { type: "decimal", precision: 18, scale: 4, required: true }
          }
        })
      ]
    });

    const postRes = await server.app.request("/api/v1/invoices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "pos", store_id: "S1", amount: "12345678901234.5678" })
    });
    expect(postRes.status).toBe(201);
    const created = ((await postRes.json()) as { data: { id: string; amount: string } }).data;
    expect(created.amount).toBe("12345678901234.5678");

    const patchChannel = await server.app.request(`/api/v1/invoices/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "web" })
    });
    expect(patchChannel.status).toBe(400);
    expect(((await patchChannel.json()) as { code: string }).code).toBe("FIELD_IMMUTABLE");

    const patchStore = await server.app.request(`/api/v1/invoices/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ store_id: "S2" })
    });
    expect(patchStore.status).toBe(400);

    // Schema diff: clean initially, detects drift when resource adds a new field
    const cleanDiff = await server.database.diffResources(server.resources);
    expect(cleanDiff.hasDrift).toBe(false);

    const driftedDiff = await server.database.diffResources([
      {
        ...server.resources[0]!,
        fields: { ...server.resources[0]!.fields, gst_no: { type: "string" } }
      }
    ]);
    expect(driftedDiff.hasDrift).toBe(true);
    expect(driftedDiff.entries[0]?.missingColumns).toContain("gst_no");

    await server.close();
  });

  test("BUG-11 & EXTRA-04: Strict JWT checks, refresh-only rotation, single-use SSE tickets & allowQueryToken:false", async () => {
    // Alg=none, 4-part, future nbf, missing exp rejected
    const noneHdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const pay = Buffer.from(JSON.stringify({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64url");
    await expect(verifyJwtToken(`${noneHdr}.${pay}.sig`, SECRET_32)).rejects.toThrow(/algorithm/i);
    await expect(verifyJwtToken("a.b.c.d", SECRET_32)).rejects.toThrow(/Malformed/i);

    const futureTok = await signAstrakeJwt({ sub: "u1", nbf: Math.floor(Date.now() / 1000) + 300 }, SECRET_32, { expiresInSeconds: 600 });
    await expect(verifyJwtToken(futureTok, SECRET_32)).rejects.toThrow(/not yet valid/i);

    const accessTok = await signAstrakeJwt({ sub: "u1", token_use: "access", type: "access" }, SECRET_32, { expiresInSeconds: 60 });
    await expect(rotateAstrakeTokens(accessTok, { secret: SECRET_32 })).rejects.toThrow(/refresh token/i);

    const server = await initAstrakeServer({
      name: "bug11-test",
      mode: "production",
      api: { base: "/api", version: "v1" },
      auth: { mode: "jwt", secret: SECRET_32 },
      database: { client: "sqlite", url: ":memory:" },
      realtime: { enabled: true, allowQueryToken: false, heartbeatIntervalMs: 0 },
      resources: [defineResource({ resource: "ping", fields: { msg: { type: "string" } } })]
    });

    const tok = await signAstrakeJwt({ sub: "u1" }, SECRET_32, { expiresInSeconds: 60 });

    // ?token= blocked when allowQueryToken: false
    const legacySse = await server.app.request(`/api/v1/ping/events?token=${tok}`);
    expect(legacySse.status).toBe(401);

    // Ticket issuance & single-use SSE consumption
    const ticketRes = await server.app.request("/__astrake/realtime/ticket", {
      method: "POST",
      headers: { authorization: `Bearer ${tok}` }
    });
    expect(ticketRes.status).toBe(200);
    const ticket = ((await ticketRes.json()) as { data: { ticket: string } }).data.ticket;

    const sseRes = await server.app.request(`/api/v1/ping/events?ticket=${ticket}`);
    expect(sseRes.status).toBe(200);
    await sseRes.body?.cancel();

    // Reusing the same single-use ticket fails with 401
    const replayTicket = await server.app.request(`/api/v1/ping/events?ticket=${ticket}`);
    expect(replayTicket.status).toBe(401);

    await server.close();
  });

  test("BUG-12 & EXTRA-05/06/07/09/10: nextSequence, query private field guard, include scope/role filter, CSV formula neutralization, docs & module ctx", async () => {
    const server = await initAstrakeServer({
      name: "extra-test",
      mode: "development",
      api: { base: "/api", version: "v1" },
      auth: { mode: "jwt", secret: SECRET_32, claimMapping: { scopes: ["store_id"] } },
      email: { source: "static", host: "localhost", port: 25, secure: false, user: "u", pass: "p", fromName: "A", fromEmail: "a@a.com" },
      database: { client: "sqlite", url: ":memory:" },
      resources: [
        defineResource({
          resource: "orgs",
          updateMethod: "patch",
          bulk: false,
          fields: {
            name: { type: "string", required: true },
            store_id: { type: "string" },
            secret_col: { type: "string", hidden: true }
          },
          permissions: { scope: { field: "store_id" } }
        }),
        defineResource({
          resource: "tasks",
          excludeFields: ["internal_tag"],
          fields: {
            title: { type: "string", required: true },
            internal_tag: { type: "string" },
            org_id: { type: "string" },
            secret_note: { type: "string", hidden: true }
          },
          relations: {
            org: { resource: "orgs", foreignKey: "org_id", type: "belongsTo" }
          }
        })
      ]
    });

    // createModuleContext exposes email & events; principal.scopes populated from scope claim
    const modCtx = createModuleContext(server);
    expect(modCtx.email).toBeDefined();
    expect(modCtx.events).toBeDefined();

    const router = new Hono<{ Variables: AstrakeHonoVariables }>();
    router.get("/me", (c) => c.json({ user: c.get("user") }));
    server.mountModule("/whoami", router, { protected: true });

    // nextSequence inside and outside transaction
    expect(await server.database.nextSequence("S1", "2026-27", "INV")).toBe(1);
    expect(await server.database.nextSequence("S1", "2026-27", "INV")).toBe(2);
    const seqInTx = await server.database.withTransaction((txDb, tx) =>
      txDb.nextSequence("S1", "2026-27", "INV", tx)
    );
    expect(seqInTx).toBe(3);

    // query.execute blocks hidden/excludeFields filtering/sorting
    const qBad = await server.query.execute(
      { resource: "tasks", filters: [{ field: "secret_note", value: "x" }] },
      { resources: server.resources, database: server.database }
    );
    expect(qBad.ok).toBe(false);

    // OpenAPI docs reflect updateMethod: "patch" and bulk: false
    const docRes = await server.app.request("/__astrake/openapi.json");
    const doc = (await docRes.json()) as { paths: Record<string, Record<string, unknown>> };
    expect(doc.paths["/api/v1/orgs/{id}"]?.patch).toBeDefined();
    expect(doc.paths["/api/v1/orgs/{id}"]?.put).toBeUndefined();
    expect(doc.paths["/api/v1/orgs/bulk"]).toBeUndefined();

    // CSV strips excludeFields & neutralizes formulas while keeping negative numbers
    const csv = exportToCsv(
      [{ id: "1", title: "=CMD('calc')", internal_tag: "LEAK", amount: -42.5, createdAt: "", updatedAt: "" }],
      defineResource({
        resource: "exp",
        excludeFields: ["internal_tag"],
        fields: {
          title: { type: "string" },
          internal_tag: { type: "string" },
          amount: { type: "number" }
        }
      })
    );
    expect(csv).not.toContain("LEAK");
    expect(csv).toContain("'=CMD('calc')");
    expect(csv).toContain("-42.5");

    const tok = await signAstrakeJwt({ sub: "u1", store_id: "store-A" }, SECRET_32, { expiresInSeconds: 60 });
    const meRes = await server.app.request("/api/v1/whoami/me", {
      headers: { authorization: `Bearer ${tok}` }
    });
    const meJson = (await meRes.json()) as { user: { scopes?: Record<string, unknown> } };
    expect(meJson.user.scopes?.store_id).toBe("store-A");

    // Include resolver respects scope on related resource
    const tokB = await signAstrakeJwt({ sub: "u2", store_id: "store-B" }, SECRET_32, { expiresInSeconds: 60 });
    const orgARes = await server.app.request("/api/v1/orgs", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tok}` },
      body: JSON.stringify({ name: "Org A" })
    });
    const orgAId = ((await orgARes.json()) as { data: { id: string } }).data.id;

    const taskRes = await server.app.request("/api/v1/tasks", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tokB}` },
      body: JSON.stringify({ title: "Cross org task", org_id: orgAId })
    });
    const taskId = ((await taskRes.json()) as { data: { id: string } }).data.id;

    const getTaskB = await server.app.request(`/api/v1/tasks/${taskId}?include=org`, {
      headers: { authorization: `Bearer ${tokB}` }
    });
    const taskData = ((await getTaskB.json()) as { data: { org: unknown } }).data;
    expect(taskData.org).toBeNull();

    await server.close();
  });

  test("BUG-10 CLI: astrake-server schema:diff exits 0 when in sync and 1 on drift", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "astrake-schema-cli-"));
    const dbPath = path.join(tmpDir, "cli.db");
    const routesDir = path.join(tmpDir, "resources");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(routesDir, { recursive: true });
    await writeFile(
      path.join(routesDir, "widget.ts"),
      `export default { kind: "resource", resource: "widget", fields: { name: { type: "string", required: true } } };\n`
    );
    await writeFile(
      path.join(tmpDir, "astrake.config.ts"),
      `export default {
  name: "cli-test",
  mode: "development",
  api: { base: "/api", version: "v1" },
  auth: { mode: "disabled" },
  database: { client: "sqlite", url: "sqlite://${dbPath.replace(/\\/g, "/")}" },
  routes: { dir: "./resources" },
  migrations: { mode: "off" }
};\n`
    );

    const cliEntry = path.resolve(import.meta.dir, "../bin/init.ts");

    // Before table exists -> drift (exit 1)
    const driftProc = Bun.spawnSync(["bun", "run", cliEntry, "schema:diff"], { cwd: tmpDir });
    expect(driftProc.exitCode).toBe(1);

    // Ensure table via initAstrakeServer, then schema:diff exits 0
    const s = await initAstrakeServer(path.join(tmpDir, "astrake.config.ts"));
    await s.close();

    const okProc = Bun.spawnSync(["bun", "run", cliEntry, "schema:diff"], { cwd: tmpDir });
    expect(okProc.exitCode).toBe(0);
    expect(okProc.stdout.toString()).toContain("Schema conformance OK");
  });
});
