# Project Overview — `@astrake/server`

## What `@astrake/server` Is

`@astrake/server` is a slim, hardened **Bun + Hono** backend framework for applications that want:

- Typed configuration in `astrake.config.ts` (`defineAstrakeConfig`)
- Schema-first resource definitions (`defineResource`)
- Auto-generated REST CRUD, bulk operations, CSV export, and sandboxed multipart file upload endpoints
- Opt-in SSE and WebSocket realtime streams with auth enforcement, tenant isolation, heartbeats, and `Last-Event-ID` replay
- Composable procedural routers (`OpenAPIHono` + `mountModule`) with validation, idempotency, and governance middlewares
- Built-in SQLite, MySQL, and PostgreSQL support via native `import { SQL } from "bun"`
- Mode-aware plain-SQL migrations and Single File Executable (`sfe-prep`) bundling
- Automatic OpenAPI 3.1.0 spec generation and dev-mode docs UI

The framework is intentionally compact and avoids plugin sprawl, heavy DI containers, third-party ORMs, or external worker queues.

## Developer Workflow

1. Install or scaffold: `bunx @astrake/server init` (or `bun add @astrake/server`)
2. Configure `astrake.config.ts` (API prefix, database client, auth mode, resources path, migrations, optional realtime/rateLimit/schedule/ai/email)
3. Declare resource schemas under `src/resources/*.ts` (or `routes/*.ts`)
4. Mount optional custom `OpenAPIHono` modules with `mountModule()` in `src/index.ts`
5. Serve `fetch` and `websocket` with `Bun.serve(...)`

## Repository Layout

- `packages/core` — Published `@astrake/server` framework package and `astrake-server` CLI
- `apps/starter` — Reference Bun application (`@astrake-server/starter`) demonstrating SQLite/MySQL/PG configs, resources, custom `OpenAPIHono` routes, migrations, and runtime tests
- `tools/` — Workspace check, build, validation, version sync, and changelog scripts

## Capabilities Exposed Today (`v1.0.0`)

- **Core Primitives:** `defineAstrakeConfig`, `defineResource`, `initAstrakeServer`, `AstrakeHttpError`, `AstrakeDatabase`, plus `OpenAPIHono`, `createRoute`, `z`
- **CRUD & Query Engine:** Pagination (`page`, `pageSize`, `totalPages`, `hasNextPage`, `nextCursor`), 12 filter operators (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `nin`, `like`, `ilike`, `isnull`, `notnull`), `?since=` delta sync, `?search=`, `?sort=`, `?include=` batched relations, `computed` virtual fields, `readOnly` / `immutable` resources, `excludeFields` / `hidden` SQL projection, and role-based `visibleTo` redaction (including CSV export)
- **Auth & Security:** `disabled` (dev/test only), `static`, `jwt` (HS256, `claimMapping`, `refreshSecret`, `customClaims`, `afterVerify`, `signAstrakeJwt`, `rotateAstrakeTokens`), and `custom` (`verify(c)` + `afterVerify`); constant-time token/signature verification; `permissions.roles`, `allow`, `allowRecord`, and `scope` enforced across CRUD, bulk, export, and realtime endpoints
- **Audit & Compliance:** `_audit_logs` with monotonic UUIDv7 IDs, optional SHA-256 hash chaining (`auditHashChain`, `verifyAuditChain()`), plus `enforceSoD`, `requireThreshold`, `requireTimeWindow`, `requirePolicy`, and `idempotency` middlewares
- **Database & Migrations:** Unified `bun` `SQL` across SQLite (WAL, `busy_timeout`, `foreign_keys`, `VACUUM INTO` auto-backup + restore on failure), MySQL, and PostgreSQL (`pool`, `schema`, `ssl`); mode-aware plain-SQL migrations with SHA-256 verification and `blockDestructive`
- **Operations:** Opt-in `realtime` (`events`, `ws`, `publishToTenant`, `createTenantSseResponse`), `Bun.cron` scheduler (`_astrake_cron_log`), `/health`, `/__astrake/health`, `/__astrake/metrics` (JSON & Prometheus `astrake_*`), and graceful `stop()` / `shutdown()`

## What `apps/starter` Proves

The starter app demonstrates the canonical consumer pattern:

- The app owns `astrake.config.ts` (plus `astrake.mysql.config.ts` and `astrake.pg.config.ts` examples)
- Declarative resources live in `apps/starter/src/resources/`
- Imperative `OpenAPIHono` endpoints live in `apps/starter/src/routes/custom.ts` and mount via `server.mountModule()`
- `Bun.serve` serves `fetch` and `websocket` and invokes `server.stop()` on `SIGINT`/`SIGTERM`

## Current Limitations

- Schema-first CRUD engine rather than a full relational ORM
- Docs UI (`/__astrake/docs`) is intentionally minimal
- No built-in visual Admin UI yet (`admin` config block is reserved)
- Init wizard is interactive and lightweight
