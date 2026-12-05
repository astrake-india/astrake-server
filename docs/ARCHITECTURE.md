# Architecture Guide — `@astrake/server`

> [!NOTE]
> `@astrake/server` is a composition toolkit built over **Bun**, **Hono**, **`@hono/zod-openapi`**, **Zod**, **Nodemailer**, and standard SQL databases ([Credits](./CREDITS.md)). Everything described here documents what is implemented in code, with **no feature or suitability guarantees** ([Legal Notice](./LEGAL.md)).

## System Flow

`@astrake/server` ships one runtime package (`packages/core`) and one reference starter app (`apps/starter`). On startup, `initAstrakeServer()`:

1. Loads and validates `astrake.config.ts` (`config.ts`) — rejecting `auth.mode: "disabled"` when `mode === "production"`.
2. Connects to the configured database (`sqlite`, `mysql`, or `postgresql`) via native `import { SQL } from "bun"` (`db.ts`), applying SQLite pragmas when configured/defaulted on SQLite.
3. Ensures `_audit_logs` and `_astrake_cron_log` tables exist, then executes mode-aware SQL migrations (`migrations.ts`).
4. Discovers file-based resources from `routes.dir` (or uses inline `config.resources`) and creates resource tables and declared indexes (`ensureResource`).
5. Registers Hono middleware (CORS, error handler, `X-Request-Id` & response headers, `c.var.*` helpers, `protectedPaths` checks) and mounts resource CRUD, bulk, CSV export, opt-in realtime SSE/WebSocket routes, docs/OpenAPI routes, static upload serving, `/health`, `/__astrake/health`, and `/__astrake/metrics`.
6. Starts enabled `Bun.cron` scheduled tasks (`scheduler.ts`) and returns `AstrakeInstance` (`fetch`, `websocket`, `app`, `mountModule`, `database`, `realtime`, `events`, `query`, `ai`, `email`, `stop`).

For clean separation between declarative schemas and procedural endpoints in consumer apps, see [Recommended Agentic Project Template](./PROJECT_TEMPLATE.md). For complete compiler-verified signatures, see [`llms-full.txt`](../llms-full.txt).

---

## Core Modules (`packages/core/src/`)

| Module | Responsibility |
|---|---|
| `index.ts` | Public exports and `@hono/zod-openapi` (`OpenAPIHono`, `createRoute`, `z`) re-exports |
| `types.ts` | Public TypeScript contracts (`AstrakeConfig`, `ResourceSchema`, `AstrakeInstance`, `AstrakeHonoVariables`, etc.) |
| `config.ts` | `defineAstrakeConfig`, `loadAstrakeConfig`, `resolveAstrakeConfig`, `validateAuth` |
| `resource.ts` | `defineResource` and `normalizeResourcePath` |
| `runtime.ts` | Hono app assembly, route generation, `mountModule`, health & Prometheus/JSON metrics, graceful shutdown |
| `db.ts` | Unified `bun` `SQL` CRUD helper, filtering/sorting/pagination, batch relation helpers, `page()`, audit hash chaining, `_astrake_cron_log`, and `_migrations` |
| `auth.ts` | HS256 JWT signing/verification/rotation (`Web Crypto`), constant-time token/signature comparisons (`timingSafeEqual`), `claimMapping`, static token, and custom verifier |
| `middleware.ts` | `requireAuth`, `requireRole`, `getPrincipal`, `requirePolicy`, `enforceSoD`, `requireThreshold`, `requireTimeWindow`, `idempotency`, `validate` (Zod v4 `.issues` aware) |
| `rate-limit.ts` | `rateLimit` middleware with `MemoryRateLimitStore` and three-client `DatabaseRateLimitStore` (`_astrake_rate_limits`) |
| `realtime.ts` | `AstrakeRealtimeHub` for SSE (`bearer-header`, `query-token`, `none`, `Uint8Array` chunks), WebSockets, `publishToTenant`, heartbeats, and `Last-Event-ID` ring-buffer replay |
| `migrations.ts` | `AstrakeMigrationEngine` (`auto`, `strict`, `off`), SHA-256 verification, destructive SQL regex checks, `embeddedFiles` |
| `sqlite-backup.ts` | SQLite `VACUUM INTO` backup (with `copyFile` fallback), retention pruning, and restore helper |
| `query.ts` | `createQueryExecutor()` programmatic query runner with batched `include` |
| `scheduler.ts` | `Bun.cron` task runner with retries, backoff, `onError`, `_astrake_cron_log`, and in-flight drain |
| `upload.ts` | Multipart file upload handling (`file` / `file[]`) and static upload serving with sandbox headers |
| `export.ts` | RFC 4180 CSV serializer (`exportToCsv`, `getCsvFilename`) |
| `ai.ts` | HTTP provider adapter (`gemini`, `openai`, `anthropic`, `kilo`, `custom`) with `_ai_usage_log` tracking |
| `email.ts` | Nodemailer SMTP adapter supporting static or DB-stored credentials |
| `events.ts` | Typed `AstrakeEventEmitter` |
| `errors.ts` | `AstrakeHttpError` |
| `utils.ts` | `parsePagination` (with `NaN` guards) and `paginated` |
| `logger.ts` | Startup banner and leveled request/event/error logger |
| `docs.ts` | Internal OpenAPI 3.1.0 builder and HTML-escaped docs UI viewer |
| `init-wizard.ts` | Interactive project scaffolder (`astrake-server init`) |

---

## Resource Model & Generated Endpoints

A resource file defines a schema via `defineResource({ resource, table?, fields, ... })`:

- **REST CRUD:** `GET`, `POST` on `/{base}/{version}/{resource}`; `GET`, `PUT`, `PATCH`, `DELETE` on `/{base}/{version}/{resource}/:id` (controlled by `readOnly`, `immutable`, `transactional`, and `updateMethod: "put" | "patch" | "both"`). Mutations execute inside a single DB transaction by default with `FOR UPDATE` locking on PG/MySQL, passing `HookContext` to `before*` hooks and as the 2nd arg to `after*(record, ctx)`, flushing `onCommit` callbacks and realtime/event emissions post-commit.
- **Bulk Operations:** `POST /{base}/{version}/{resource}/bulk` supporting `{ operation: "create" | "update" | "delete", records: [...] }` (opt-out via `bulk: false`, bounded by `maxBatchSize`), evaluating `readOnly`, `immutable`, method permissions, `scope`, `allowRecord`, `before*`/`after*` hooks, audit logging, and namespaced `resource:{name}:after*` events.
- **CSV Export:** `GET /{base}/{version}/{resource}/export/csv` when `export.csv` is configured, evaluating `scope`, `visibleTo`, `excludeFields`, `writeOnly`/`encrypted` redaction, and safe spreadsheet formula neutralization.
- **File Uploads:** Multipart `POST` / `PUT` / `PATCH` for `file` / `file[]` fields checked against `fileOptions` and served at `{upload.serveAt ?? "/__astrake/uploads"}/:filename` (auth-protected by default when auth is enabled unless `upload.auth: "public"` or `fileOptions.public: true`) with `Content-Security-Policy: sandbox; default-src 'none'`, `X-Content-Type-Options: nosniff`, and `Content-Disposition: attachment`.
- **Realtime (Opt-In):** `/{sseSuffix}` (default `events`) and `/{websocketSuffix}` (default `ws`) mounted only when `realtime.enabled === true`.
- **Filtering & Delta Sync:** Supports `?search=`, `?sort=`, `?cursor=`, `?include=` (batched `resolveIncludesBatch`), `?since=<ISO>` (`updated_at > since`), and `field__op` (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `nin`, `like`, `ilike`, `isnull`, `notnull`).

---

## Authentication & Permission Helpers

- **Environment Check:** `auth.mode: "disabled"` is allowed in `development` and `test`, and throws in `production`.
- **Supported Modes:**
  - `"static"` — shared token checked with constant-time comparison against `Authorization` (or custom `header`).
  - `"jwt"` — HS256 Web Crypto verification with constant-time signature checks, `exp`, `issuer`, `audience`, `clockSkewSeconds`, `claimMapping`, `refreshSecret`, `signAstrakeJwt()`, `rotateAstrakeTokens()`, and `afterVerify`.
  - `"custom"` — user-supplied `verify(c)` callback plus optional `afterVerify` hook.
- **Resource & Route Helpers:**
  - Resource `auth`: `{ mode: "inherit" | "public" | "protected" }`.
  - Resource `permissions`: `roles` (`string[]`), `allow(auth, method)`, `allowRecord(auth, record)`, and `scope: { field }` evaluated across reads, mutations, bulk, export, and realtime streams.
  - Global `protectedPaths` / `publicPaths` wildcard patterns (`/*`).
  - Composable route middlewares: `requireAuth()`, `requireRole()`, `requirePolicy()`, `enforceSoD()`, `requireThreshold()`, `requireTimeWindow()`.

---

## Database, Migrations & Audit Table Helpers

- **Three-Client Seam (`db.ts`):** Uses `import { SQL } from "bun"` across `sqlite`, `mysql`, and `postgresql` (`pool`, `schema` mapped to `search_path`, `ssl`, `statementTimeoutMs`, `maxRows`).
- **SQLite Pragmas & Backup Helper:** File-backed SQLite sets `WAL`, `busy_timeout = 5000`, `synchronous = NORMAL`, `foreign_keys = ON`, and `cache_size = -64000`, checkpoints WAL on `close()`, and runs `VACUUM INTO` pre-migration backups (with `maxRetainedBackups` pruning and restore on failure) when `autoBackup: true`.
- **Migrations (`migrations.ts`):** Plain SQL files (`YYYYMMDD_NNN_description.sql`) or `embeddedFiles` generated by `astrake-server sfe-prep`. Modes: `"auto"` (dev default), `"strict"` (prod default), `"off"` (test default). Computes SHA-256 checksums on applied migrations and checks for `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, and `DELETE FROM` patterns when `blockDestructive: true` (default in `production`).
- **Hash-Chained Audit Table Helper:** Writes `_audit_logs` (`id`, `resource`, `action`, `record_id`, `actor_subject`, `actor_strategy`, `old_value`, `new_value`, `request_id`, `request_path`, `timestamp`, `tenant_id`, `previous_hash`, `chained_hash`) using UUIDv7 IDs and `canonicalJson()`. Link continuity can be checked with `database.verifyAuditChain(tenantId?)`.

---

## Realtime, OpenAPI, Idempotency & Observability

- **Realtime Hub (`realtime.ts`):** Bridges `AstrakeEventEmitter` CRUD events, `realtime.broadcast()`, and tenant-isolated `realtime.publishToTenant()` / `createTenantSseResponse()`. Supports `query-token`, `bearer-header`, and `none` SSE auth modes, emits `id: <seq>` frames, periodic `: ping\n\n` heartbeats (`heartbeatIntervalMs: 25000`), and replays buffered events via `Last-Event-ID` or `?lastEventId=`.
- **OpenAPI 3.1.0 Merging:** `mountModule(path, router, options)` merges `@hono/zod-openapi` (`OpenAPIHono`) schemas and Hono `router.routes` into `/__astrake/openapi.json`, inherits global `config.rateLimit` unless opted out, and attaches auth, role checks, and procedural audit logging.
- **Idempotency (`middleware.ts`):** `idempotency({ store: "memory" | "database" })` hashes `METHOD:PATH:BODY` with SHA-256, caches `2xx` responses (`X-Idempotency-Replayed: true`), and returns `409 IDEMPOTENCY_CONFLICT` on mismatched payload reuse.
- **Observability & Shutdown:** `/health` and `/__astrake/health` execute `SELECT 1` (`200` / `503`); `/__astrake/metrics` serves JSON and Prometheus (`astrake_*`) metrics; `stop()` / `shutdown()` runs `onShutdown` hooks, drains active `Bun.cron` tasks, closes SSE/WebSocket connections, and closes the database connection.
