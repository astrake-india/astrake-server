# Project Overview — `@astrake/server`

## Purpose & Philosophy

`@astrake/server` is a typed **Bun + Hono** composition toolkit whose core purpose is to make it easier to create complex backend applications by assembling a standard set of open-source tools, coding languages, and protocols under one consistent configuration (`astrake.config.ts`) and schema (`defineResource`) workflow.

Rather than replacing underlying ecosystems, `@astrake/server` connects:
- **Bun** (`bun` `SQL`, `Bun.serve`, `Bun.cron`, Web Crypto)
- **Hono** and **`@hono/zod-openapi`** (HTTP routing, CORS, WebSocket adapter, OpenAPI 3.1.0)
- **Zod** (schema validation)
- **Nodemailer** (SMTP email transport)
- **TypeScript** (strict static contracts)
- **SQLite, PostgreSQL, and MySQL** (standard relational storage engines)

See [Open-Source Credits](./CREDITS.md) for full attribution.

> [!IMPORTANT]
> **Strict No-Guarantee Notice:** All documentation for `@astrake/server` is maintained exclusively inside https://github.com/astrake-india/astrake-server. `@astrake/server` is provided **"as is"** under the MIT License and **strictly does not guarantee any feature, security outcome, uptime, or fitness for any purpose** ([`LEGAL.md`](./LEGAL.md)).

---

## Developer Workflow

1. Install or scaffold: `bunx @astrake/server init` (or `bun add @astrake/server`)
2. Configure `astrake.config.ts` (API prefix, database client, auth mode, resources directory, migrations, optional realtime/rateLimit/schedule/ai/email)
3. Declare resource schemas under `src/resources/*.ts` (or `routes/*.ts`)
4. Mount optional procedural `OpenAPIHono` modules with `mountModule()` in `src/index.ts`
5. Serve `fetch` and `websocket` with `Bun.serve(...)`

---

## Repository Layout

- `packages/core` — Published `@astrake/server` framework package and `astrake-server` CLI
- `apps/starter` — Reference Bun application (`@astrake-server/starter`) showing SQLite/MySQL/PG configs, resources, custom `OpenAPIHono` routes, migrations, and runtime tests
- `tools/` — Workspace check, build, validation, version sync, and changelog scripts
- `docs/` — GitHub-hosted project, credits, architecture, development, release, template, legal, and roadmap documentation

---

## Implemented Surfaces (`1.0.x`)

- **Core Primitives:** `defineAstrakeConfig`, `defineResource`, `initAstrakeServer`, `AstrakeHttpError`, `AstrakeDatabase`, plus re-exported `OpenAPIHono`, `createRoute`, `z`
- **CRUD & Query Helpers:** Pagination (`page`, `pageSize`, `totalPages`, `hasNextPage`, `nextCursor`), 12 filter operators (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `nin`, `like`, `ilike`, `isnull`, `notnull`), `?since=` filtering, `?search=`, `?sort=`, `?include=` batched relations, `computed` virtual fields, `readOnly` / `immutable` resources, `excludeFields` / `hidden` projection, and `visibleTo` role redaction
- **Auth & Permission Helpers:** `disabled` (blocked in `production`), `static`, `jwt` (HS256 via Web Crypto, `claimMapping`, `refreshSecret`, `customClaims`, `afterVerify`, `signAstrakeJwt`, `rotateAstrakeTokens`), and `custom` (`verify(c)` + `afterVerify`); constant-time token/HMAC helpers; `permissions.roles`, `allow`, `allowRecord`, and `scope` checks
- **Audit & Middleware Helpers:** `_audit_logs` table writer (`auditHashChain`, `verifyAuditChain()`), plus opt-in `enforceSoD`, `requireThreshold`, `requireTimeWindow`, `requirePolicy`, `idempotency`, `validate`, and `rateLimit` middlewares
- **Database & Migrations:** Unified `import { SQL } from "bun"` wrapper across SQLite (`WAL`, `busy_timeout`, `foreign_keys`, `VACUUM INTO` backup/restore helpers), MySQL, and PostgreSQL (`pool`, `schema`, `ssl`); plain-SQL migrations with SHA-256 verification and regex-based `blockDestructive` checks
- **Operations:** Opt-in `realtime` (`events`, `ws`, `publishToTenant`, `createTenantSseResponse`), `Bun.cron` scheduler (`_astrake_cron_log`), `/health`, `/__astrake/health`, `/__astrake/metrics` (JSON & Prometheus `astrake_*`), and `stop()` / `shutdown()` lifecycle cleanup

---

## Current Limitations

- Schema-first CRUD layer over `bun` `SQL` rather than a full relational ORM or query builder
- Internal docs viewer (`/__astrake/docs`) is intentionally minimal
- No built-in visual Admin UI (`admin` config block is reserved)
- Init wizard (`astrake-server init`) scaffolds a minimal starter layout
- External documentation websites are not maintained; all docs live strictly in this repository
