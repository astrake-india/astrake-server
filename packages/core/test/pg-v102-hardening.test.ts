import { SQL } from "bun";
import { afterEach, describe, expect, test } from "bun:test";
import { initAstrakeServer, defineResource, AstrakeHttpError, AstrakeDatabase, AstrakeEventEmitter } from "../src/index";
import pgConfig from "./pg.config";

describe("PostgreSQL v1.0.2 Hardening & Concurrency", () => {
  const activeCleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (activeCleanups.length > 0) {
      const fn = activeCleanups.pop();
      try {
        await fn?.();
      } catch {}
    }
  });

  test("FOR UPDATE serializes concurrent workflow transitions and rolls back atomic afterCreate failures", async () => {
    const setupDb = new AstrakeDatabase(pgConfig.database as any, new AstrakeEventEmitter());
    await setupDb.connect();
    await setupDb.sql.unsafe(`CREATE SCHEMA IF NOT EXISTS "astrake_test_schema"`);
    await setupDb.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."pg_qc_orders"`);
    await setupDb.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."pg_qc_children"`);
    await setupDb.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."_audit_logs"`);
    await setupDb.close();

    const server = await initAstrakeServer({
      name: "pg-v102-tx",
      mode: "test",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { ...(pgConfig.database as any), auditHashChain: true },
      migrations: { mode: "off" },
      resources: [
        defineResource({
          resource: "pg_qc_orders",
          audit: { hashChain: true },
          fields: {
            code: { type: "string", required: true },
            status: { type: "string", default: "pending" },
            fail_after: { type: "boolean", default: false }
          },
          hooks: {
            async afterCreate(record, ctx) {
              await ctx!.database.sql.unsafe(
                `INSERT INTO "astrake_test_schema"."pg_qc_children" ("id", "order_id") VALUES ('${crypto.randomUUID()}', '${String(record.id)}')`
              );
              if (record.fail_after) {
                throw new AstrakeHttpError(409, "FORCE_ROLLBACK", "Rollback test");
              }
            },
            async beforeUpdate(ctx) {
              if (ctx.existing?.status === "passed" && ctx.input.status === "passed") {
                throw new AstrakeHttpError(409, "ALREADY_PASSED", "Order already passed QC");
              }
              await Bun.sleep(40);
              return ctx.input;
            }
          }
        })
      ]
    });
    activeCleanups.push(() => server.database.sql.close({ timeout: 1 }));

    try {
      await server.database.sql.unsafe(
        `CREATE TABLE "astrake_test_schema"."pg_qc_children" ("id" TEXT PRIMARY KEY, "order_id" TEXT NOT NULL)`
      );

      // 1. Atomic rollback on PostgreSQL
      const rollbackRes = await server.app.request("/api/v1/pg_qc_orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "ORD-ROLLBACK", fail_after: true })
      });
      expect(rollbackRes.status).toBe(409);
      expect(await server.database.sql.unsafe(`SELECT * FROM "astrake_test_schema"."pg_qc_orders"`)).toHaveLength(0);
      expect(await server.database.sql.unsafe(`SELECT * FROM "astrake_test_schema"."pg_qc_children"`)).toHaveLength(0);
      expect(await server.database.sql.unsafe(`SELECT * FROM "astrake_test_schema"."_audit_logs"`)).toHaveLength(0);

      // 2. Concurrent PATCH transitions serialize via FOR UPDATE
      const createRes = await server.app.request("/api/v1/pg_qc_orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "ORD-RACE", fail_after: false })
      });
      expect(createRes.status).toBe(201);
      const id = ((await createRes.json()) as { data: { id: string } }).data.id;

      const [r1, r2] = await Promise.all([
        server.app.request(`/api/v1/pg_qc_orders/${id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status: "passed" })
        }),
        server.app.request(`/api/v1/pg_qc_orders/${id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status: "passed" })
        })
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);
    } finally {
      await server.database.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."pg_qc_orders"`);
      await server.database.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."pg_qc_children"`);
      await server.close();
    }
  });

  test("pg_advisory_xact_lock produces unbroken SHA-256 chain across 20 concurrent writes", async () => {
    const setupDb = new AstrakeDatabase(pgConfig.database as any, new AstrakeEventEmitter());
    await setupDb.connect();
    await setupDb.sql.unsafe(`CREATE SCHEMA IF NOT EXISTS "astrake_test_schema"`);
    await setupDb.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."pg_chain_items"`);
    await setupDb.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."_audit_logs" CASCADE`);
    await setupDb.close();

    const server = await initAstrakeServer({
      name: "pg-v102-audit",
      mode: "test",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { ...(pgConfig.database as any), auditHashChain: true },
      migrations: { mode: "off" },
      resources: [
        defineResource({
          resource: "pg_chain_items",
          audit: { hashChain: true },
          fields: { seq_label: { type: "string", required: true } }
        })
      ]
    });
    activeCleanups.push(() => server.database.sql.close({ timeout: 1 }));

    try {
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          server.app.request("/api/v1/pg_chain_items", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ seq_label: `item-${i}` })
          })
        )
      );

      const chain = await server.database.verifyAuditChain();
      expect(chain.valid).toBe(true);
      expect(chain.checkedCount).toBe(20);
    } finally {
      await server.database.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."pg_chain_items"`);
      await server.close();
    }
  });

  test("auditImmutable trigger blocks UPDATE and DELETE on _audit_logs", async () => {
    const setupDb = new AstrakeDatabase(pgConfig.database as any, new AstrakeEventEmitter());
    await setupDb.connect();
    await setupDb.sql.unsafe(`CREATE SCHEMA IF NOT EXISTS "astrake_test_schema"`);
    await setupDb.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."pg_immutable_items"`);
    await setupDb.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."_audit_logs" CASCADE`);
    await setupDb.close();

    const server = await initAstrakeServer({
      name: "pg-v102-immutable",
      mode: "test",
      api: { base: "/api", version: "v1" },
      auth: { mode: "disabled" },
      database: { ...(pgConfig.database as any), auditHashChain: true, auditImmutable: true },
      migrations: { mode: "off" },
      resources: [
        defineResource({
          resource: "pg_immutable_items",
          audit: { hashChain: true },
          fields: { seq_label: { type: "string", required: true } }
        })
      ]
    });
    activeCleanups.push(() => server.database.sql.close({ timeout: 1 }));

    try {
      const res = await server.app.request("/api/v1/pg_immutable_items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ seq_label: "immutable-1" })
      });
      expect(res.status).toBe(201);

      const assertTamperBlocked = async (sqlText: string) => {
        const probe = new SQL((pgConfig.database as { url: string }).url, { max: 1 });
        activeCleanups.push(() => probe.close({ timeout: 1 }));
        let caught: unknown;
        try {
          await probe.unsafe(sqlText).simple();
        } catch (err) {
          caught = err;
        } finally {
          await probe.close({ timeout: 1 });
        }
        expect(caught).toBeDefined();
        expect(String(caught)).toMatch(/immutable/i);
      };

      await assertTamperBlocked(`UPDATE "astrake_test_schema"."_audit_logs" SET "new_value" = '{"tampered":true}'`);
      await assertTamperBlocked(`DELETE FROM "astrake_test_schema"."_audit_logs"`);
    } finally {
      await server.database.sql.unsafe(`DROP TRIGGER IF EXISTS "trg_audit_logs_immutable" ON "astrake_test_schema"."_audit_logs"`).simple();
      await server.database.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."pg_immutable_items"`).simple();
      await server.close();
    }
  });

  test("NUMERIC(18,2)/(18,4) DDL, diffResources(), and 20-concurrent nextSequence()", async () => {
    const db = new AstrakeDatabase(pgConfig.database as any, new AstrakeEventEmitter());
    await db.connect();
    activeCleanups.push(() => db.sql.close({ timeout: 1 }));
    try {
      await db.sql.unsafe(`CREATE SCHEMA IF NOT EXISTS "astrake_test_schema"`);
      await db.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."pg_decimal_ledger"`);
      await db.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."_astrake_sequences"`);

      const resDef = defineResource({
        resource: "pg_decimal_ledger",
        fields: {
          amount: { type: "decimal", precision: 18, scale: 2, required: true },
          weight_grams: { type: "decimal", precision: 18, scale: 4, required: true }
        }
      });

      await db.ensureResource(resDef);

      const cols = await db.sql.unsafe<Array<{ column_name: string; data_type: string; numeric_precision: number; numeric_scale: number }>>(
        `SELECT column_name, data_type, numeric_precision, numeric_scale
         FROM information_schema.columns
         WHERE table_schema = 'astrake_test_schema' AND table_name = 'pg_decimal_ledger'`
      );
      const byName = new Map(cols.map((c) => [c.column_name, c]));
      expect(byName.get("amount")?.numeric_precision).toBe(18);
      expect(byName.get("amount")?.numeric_scale).toBe(2);
      expect(byName.get("weight_grams")?.numeric_precision).toBe(18);
      expect(byName.get("weight_grams")?.numeric_scale).toBe(4);

      const created = await db.create(resDef, { amount: "12345.67", weight_grams: "99.1234" });
      expect(created.amount).toBe("12345.67");
      expect(created.weight_grams).toBe("99.1234");

      const cleanDiff = await db.diffResources([resDef]);
      expect(cleanDiff.hasDrift).toBe(false);

      const driftDiff = await db.diffResources([
        { ...resDef, fields: { ...resDef.fields, extra_col: { type: "string" } } }
      ]);
      expect(driftDiff.hasDrift).toBe(true);
      expect(driftDiff.entries[0]?.missingColumns).toContain("extra_col");

      // 20 concurrent nextSequence calls produce unique 1..20
      await db.ensureSequencesTable();
      const nums = await Promise.all(
        Array.from({ length: 20 }, () => db.nextSequence("store-pg", "2026-27", "INV"))
      );
      expect([...nums].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    } finally {
      await db.sql.unsafe(`DROP TABLE IF EXISTS "astrake_test_schema"."pg_decimal_ledger"`);
      await db.close();
    }
  });
});
