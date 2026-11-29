# Architecture Guide — `@astrake/server`

## System Flow

`@astrake/server` ships one runtime package (`packages/core`) and one reference starter app (`apps/starter`). On startup, `initAstrakeServer()`:

1. Loads and validates `astrake.config.ts` (`config.ts`) — blocking `auth.mode: "disabled"` in `production`.
2. Connects to the configured database (`sqlite`, `mysql`, or `postgresql`) via native `import { SQL } from "bun"` (`db.ts`), applying SQLite pragmas when using SQLite.
3. Ensures `_audit_logs` and `_astrake_cron_log` tables exist, then executes mode-aware SQL migrations (`migrations.ts`).
4. Discovers file-based resources from `routes.dir` (or uses inline `config.resources`) and ensures resource tables and indexes exist (`ensureResource`).
5. Registers Hono middleware (CORS, error boundary, `X-Request-Id` & security headers, `c.var.*` helpers, `protectedPaths` guards) and mounts resource CRUD, bulk, CSV export, optional realtime SSE/WebSocket routes, docs/OpenAPI routes, sandboxed upload serving, `/health`, `/__astrake/health`, and `/__astrake/metrics`.
6. Starts any configured `Bun.cron` scheduled tasks (`scheduler.ts`) and returns the `AstrakeInstance` (`fetch`, `websocket`, `app`, `mountModule`, `database`, `realtime`, `events`, `query`, `ai`, `email`, `stop`).

For clean separation between declarative schemas and procedural endpoints in consumer apps, see the [Recommended Agentic Project Template](./PROJECT_TEMPLATE.md).

---

## Core Modules (`packages/core/src/`)

| Module | Responsibility |
|---|---|
| `index.ts` | Public exports and `@hono/zod-openapi` re-exports |
| `types.ts` | Public TypeScript contracts (`AstrakeConfig`, `ResourceSchema`, `AstrakeInstance`, `AstrakeHonoVariables`, etc.) |
| `config.ts` | `defineAstrakeConfig`, `loadAstrakeConfig`, `resolveAstrakeConfig`, `validateAuth` |
| `resource.ts` | `defineResource` and `normalizeResourcePath` |
| `runtime.ts` | Hono app assembly, route generation, `mountModule`, health & Prometheus/JSON metrics, graceful shutdown |
| `db.ts` | Unified `bun` `SQL` CRUD engine, filtering/sorting/pagination, batch relation helpers, `page()`, audit hash chaining, `_astrake_cron_log`, and `_migrations` ledger |
| `auth.ts` | Constant-time HS256 JWT signing/verification/rotation (`Web Crypto`), `claimMapping`, static token, and custom verifier |
| `middleware.ts` | `requireAuth`, `requireRole`, `getPrincipal`, `requirePolicy`, `enforceSoD`, `requireThreshold`, `requireTimeWindow`, `idempotency`, `validate` (Zod v4 `.issues` aware) |
| `rate-limit.ts` | `rateLimit` middleware with `MemoryRateLimitStore` and three-client `DatabaseRateLimitStore` (`_astrake_rate_limits`) |
| `realtime.ts` | `AstrakeRealtimeHub` for SSE (`bearer-header`, `query-token`, `none`), WebSockets, `publishToTenant`, heartbeats, and `Last-Event-ID` ring-buffer replay |
| `migrations.ts` | `AstrakeMigrationEngine` (`auto`, `strict`, `off`), SHA-256 verification, destructive guards, `embeddedFiles` |
| `sqlite-backup.ts` | Atomic `VACUUM INTO` backup (with `copyFile` fallback), retention pruning, and auto-restore |
| `query.ts` | `createQueryExecutor()` schema-validated programmatic query runner with batched `include` |
| `scheduler.ts` | `Bun.cron` task runner with retries, exponential backoff, `onError`, `_astrake_cron_log`, and in-flight drain |
| `upload.ts` | Multipart file upload handling (`file` / `file[]`) and sandboxed static upload serving |
| `export.ts` | Zero-dependency RFC 4180 CSV serializer |
| `ai.ts` | Dialect-aware multi-provider AI gateway (`gemini`, `openai`, `anthropic`, `kilo`, `custom`) with `_ai_usage_log` |
| `email.ts` | Dialect-aware Nodemailer SMTP service supporting static or DB-stored credentials |
| `events.ts` | Typed `AstrakeEventEmitter` |
| `errors.ts` | `AstrakeHttpError` |
| `utils.ts` | `parsePagination` (with `NaN` guards) and `paginated` |
| `logger.ts` | Startup banner and leveled request/event/error logger |
| `docs.ts` | Internal OpenAPI 3.1.0 builder and HTML-escaped docs UI renderer |
| `init-wizard.ts` | Interactive project scaffolder (`astrake-server init`) |

---

## Resource Model & Generated Endpoints

A resource file defines a schema via `defineResource({ resource, table?, fields, ... })`:

- **REST CRUD:** `GET`, `POST` on `/{base}/{version}/{resource}`; `GET`, `PUT`, `PATCH`, `DELETE` on `/{base}/{version}/{resource}/:id` (controlled by `readOnly`, `immutable`, and `updateMethod: "put" | "patch" | "both"`).
- **Bulk Operations:** `POST /{base}/{version}/{resource}/bulk` supporting `{ operation: "create" | "update" | "delete", records: [...] }`, enforcing `immutable`, method permissions, `scope`, `allowRecord`, `writeAudit`, and namespaced `resource:{name}:after*` events.
- **CSV Export:** `GET /{base}/{version}/{resource}/export/csv` when `export.csv` is configured, enforcing `scope` and `visibleTo` redaction.
- **File Uploads:** Multipart `POST` for `file` / `file[]` fields validated via `fileOptions` and served at `{upload.serveAt ?? "/__astrake/uploads"}/:filename` with `Content-Security-Policy: sandbox; default-src 'none'` and `Content-Disposition: attachment`.
- **Realtime (Opt-In):** `/{sseSuffix}` (default `events`) and `/{websocketSuffix}` (default `ws`) mounted only when `realtime.enabled === true`.
- **Filtering & Delta Sync:** Supports `?search=`, `?sort=`, `?cursor=`, `?include=` (batched `resolveIncludesBatch`), `?since=<ISO>` (`updated_at > since`), and `field__op` (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `nin`, `like`, `ilike`, `isnull`, `notnull`).

---

## Authentication & Authorization

- **Environment Guard:** `auth.mode: "disabled"` is allowed in `development` and `test`, and throws in `production`.
- **Supported Production Modes:**
  - `"static"` — shared token checked in constant time against `Authorization` (or custom `header`).
  - `"jwt"` — HS256 Web Crypto verification with constant-time signature checks, `exp`, `issuer`, `audience`, `clockSkewSeconds`, `claimMapping`, `refreshSecret`, `signAstrakeJwt()`, `rotateAstrakeTokens()`, and `afterVerify`.
  - `"custom"` — user-supplied `verify(c)` callback plus optional `afterVerify` hook.
- **Resource & Route Guards:**
  - Resource `auth`: `{ mode: "inherit" | "public" | "protected" }`.
  - Resource `permissions`: `roles` (`string[]`), `allow(auth, method)`, `allowRecord(auth, record)`, and `scope: { field }` enforced across reads, mutations, bulk, export, and realtime streams.
  - Global `protectedPaths` / `publicPaths` wildcard patterns (`/*`).
  - Composable route middlewares: `requireAuth()`, `requireRole()`, `requirePolicy()`, `enforceSoD()`, `requireThreshold()`, `requireTimeWindow()`.

---

## Database, Migrations & Audit Ledger

- **Three-Client Seam (`db.ts`):** Uses `import { SQL } from "bun"` across `sqlite`, `mysql`, and `postgresql` (`pool`, `schema` mapped to `search_path`, `ssl`, `statementTimeoutMs`, `maxRows`).
- **SQLite Pragmas & Atomic Backups:** File-backed SQLite automatically sets `WAL`, `busy_timeout = 5000`, `synchronous = NORMAL`, `foreign_keys = ON`, and `cache_size = -64000`, checkpoints WAL on `close()`, and runs `VACUUM INTO` pre-migration backups (with `maxRetainedBackups` pruning and automatic restore on migration failure) when `autoBackup: true`.
- **Migrations (`migrations.ts`):** Plain SQL files (`YYYYMMDD_NNN_description.sql`) or `embeddedFiles` generated by `astrake-server sfe-prep`. Modes: `"auto"` (dev default), `"strict"` (prod default), `"off"` (test default). Verifies SHA-256 checksums on every applied migration and blocks `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, and `DELETE FROM` when `blockDestructive: true` (default in `production`).
- **Tamper-Evident Audit Ledger:** Writes `_audit_logs` (`id`, `resource`, `action`, `record_id`, `actor_subject`, `actor_strategy`, `old_value`, `new_value`, `request_id`, `request_path`, `timestamp`, `tenant_id`, `previous_hash`, `chained_hash`) using monotonic UUIDv7 IDs and `canonicalJson()`. Integrity can be verified at any time via `database.verifyAuditChain(tenantId?)`.

---

## Realtime, OpenAPI, Governance & Observability

- **Realtime Hub (`realtime.ts`):** Bridges `AstrakeEventEmitter` CRUD events, `realtime.broadcast()`, and tenant-isolated `realtime.publishToTenant()` / `createTenantSseResponse()`. Supports `query-token`, `bearer-header`, and `none` SSE auth modes, emits `id: <seq>` frames, periodic `: ping\n\n` heartbeats (`heartbeatIntervalMs: 25000`), and replays missed buffered events via `Last-Event-ID` or `?lastEventId=`.
- **OpenAPI 3.1.0 Introspection:** `mountModule(path, router, options)` merges `@hono/zod-openapi` (`OpenAPIHono`) schemas and Hono `router.routes` into `/__astrake/openapi.json`, inherits global `config.rateLimit` unless opted out, and attaches auth, role checks, and procedural audit logging.
- **Idempotency (`middleware.ts`):** `idempotency({ store: "memory" | "database" })` hashes `METHOD:PATH:BODY` with SHA-256, caches `2xx` responses (`X-Idempotency-Replayed: true`), and rejects mismatched payload reuse with `409 IDEMPOTENCY_CONFLICT`.
- **Observability & Graceful Drain:** `/health` and `/__astrake/health` execute `SELECT 1` (`200` / `503`); `/__astrake/metrics` serves JSON and Prometheus (`astrake_*`) metrics; `stop()` / `shutdown()` executes `onShutdown` hooks, drains in-flight `Bun.cron` tasks, closes SSE/WebSocket connections, and closes the database cleanly.
