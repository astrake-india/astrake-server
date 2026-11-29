# `@astrake/server` Agent Guide

Operating guide for AI coding agents working in the `@astrake/server` monorepo and in parent applications consuming `@astrake/server` (`v1.0.0`).

## Mission & Architecture

`@astrake/server` is a slim, hardened Bun + Hono framework, not a plugin-heavy platform. Keep the repository aligned with this model:
- **One published package:** `packages/core` → `@astrake/server`
- **One reference app:** `apps/starter` → `@astrake-server/starter`
- **One main workflow:** typed config (`astrake.config.ts`) + schema-first resources (`defineResource`) + generated runtime (`initAstrakeServer`) + optional procedural `OpenAPIHono` modules (`mountModule`)

Prefer extending the existing runtime over introducing package sprawl, external ORMs, or background worker layers.

## First Places to Read & Change Pattern

- `packages/core/src/` — framework source (`types.ts`, `config.ts`, `resource.ts`, `runtime.ts`, `db.ts`, `auth.ts`, `middleware.ts`, `realtime.ts`, `migrations.ts`, etc.)
- `apps/starter/` — reference Bun app showing config, resources, procedural routes, and migrations
- Documentation & AI context: `README.md`, `llms.txt`, `llms-full.txt`, `docs/PROJECT.md`, `docs/ARCHITECTURE.md`, `docs/DEVELOPMENT.md`, `CHANGELOG.md`

**Standard Change Pattern:**
1. Update shared types in `packages/core/src/types.ts` first if the public surface changes.
2. Update runtime/DB logic in `packages/core/src/runtime.ts`, `db.ts`, or adjacent modules.
3. Demonstrate usage in `apps/starter`.
4. Add or update tests under `packages/core/test/` or `apps/starter/tests/`.
5. Update docs (`README.md`, `llms.txt`, `llms-full.txt`, `docs/*`) in the same change.

## Agentic Hard Rules (Fail-Safe Workflow)

1. **Three-Environment Parity:**
   - **Local:** Runs the full test suite (`bun test --jobs=1`) when `TEST_PG_URL` is configured in `.env` (4 `pg-*.test.ts` files containing 6 PG integration tests require PostgreSQL; all remaining tests run against in-memory/local SQLite).
   - **CI Pull Request (`ci.yml`):** GitHub Actions with PostgreSQL 16 service container (`TEST_PG_URL=postgres://astrake_test:astrake_test@localhost:5432/astrake_test`).
   - **CI Release (`release.yml`):** Triggers on `VERSION` bump on `main` or `v*` tag push; publishes via **npm OIDC Trusted Publishing** (`--provenance`).
2. **Release Gate Rule:** Any commit touching `packages/core/src/db.ts`, `packages/core/test/pg-*.test.ts`, `.github/workflows/*.yml`, or `bun-types` boundaries MUST go through a feature branch + Pull Request with green CI before merging to `main`. Never push these directly to `main`.
3. **Type-First Research Rule:** Before writing code calling a native `bun:*` API (`SQL`, `Bun.serve`, `Bun.cron`, `Bun.CryptoHasher`, etc.), read the exact type definitions in `node_modules/bun-types/*.d.ts`. Never guess signatures or use `as any` to silence type errors.
4. **Scratch File Policy:** Temporary scripts belong in `tools/scratch/` (git-ignored). Clean up all scratch files before committing.

## Procedural Route Heuristics (`v1.0.0`)

When writing custom non-CRUD routes mounted via `mountModule`:
1. **OpenAPI & Typing:** Use `new OpenAPIHono<{ Variables: AstrakeHonoVariables }>()` and mount via `mountModule()` at startup before dispatching requests so specs merge into `/__astrake/openapi.json`.
2. **Validation:** Use `validate({ json, query, params })` or `OpenAPIHono` `createRoute` schemas; read typed inputs from `c.var.valid`.
3. **Standard Envelopes:** Always return `c.var.ok(data, meta?)`, `c.var.list(rows, meta)`, `c.var.created(data)`, `c.var.noContent()`, or `c.var.fail(code, msg, status, details?)`.
4. **Error Boundaries:** Throw `AstrakeHttpError` for controlled HTTP errors. Never leak raw stack traces.
5. **Paginated Custom Queries:** Wrap custom list queries in `c.var.db.page(fragment, opts)` so responses obey pagination and `maxRows` bounds.
6. **Governance & Idempotency:** Apply `idempotency({ store: "database" | "memory" })`, `enforceSoD()`, `requireThreshold()`, `requireTimeWindow()`, and `requirePolicy()` on sensitive mutations.
7. **Secure Mounts:** Pass explicit bounds to `mountModule(path, router, { protected: true, roles: [...], rateLimit: true, audit: true, openApiTags: [...] })`.

## Architectural Constraints (`v1.0.0`)

- **Config Shape (`astrake.config.ts`):** Top-level config uses `name`, `mode`, `api: { base, version }`, `database: { client, url }`, `auth: { mode }`, `routes: { dir }`. Never hallucinate `db:`, `auth.type:`, or `base:`.
- **Resource Schema:** Fields live directly under `fields: { ... }`. File options live under `fileOptions: { accept, maxSize, maxCount }`. `permissions.roles` is `string[]`. `auth` is `{ mode?: "inherit" | "public" | "protected" }`. `updateMethod` is lowercase `"put" | "patch" | "both"`.
- **Auth Modes:** `"disabled"` is strictly blocked in `production`. Supported production modes: `"static"`, `"jwt"` (`claimMapping`, `refreshSecret`, `customClaims`, `afterVerify`, `signAstrakeJwt`, `rotateAstrakeTokens`), and `"custom"` (`verify(c)` + `afterVerify`).
- **Database Layer:** Unified `import { SQL } from "bun"` inside `packages/core/src/db.ts` supporting `"sqlite"`, `"mysql"`, and `"postgresql"`. Keep all dialect-specific SQL in `db.ts`. File SQLite enables `WAL`, `busy_timeout = 5000`, `synchronous = NORMAL`, `foreign_keys = ON`, `cache_size = -64000`, plus `VACUUM INTO` auto-backup and restore on migration failure when `autoBackup: true`.
- **Migrations:** Plain SQL files (`YYYYMMDD_NNN_description.sql`) or `embeddedFiles` via `astrake-server sfe-prep`. `status()` verifies SHA-256 checksums. Production defaults to `mode: "strict"` and `blockDestructive: true`.
- **Audit Ledger:** `auditHashChain: true` or `audit: { hashChain: true }` enables SHA-256 hash chaining in `_audit_logs`, verifiable via `database.verifyAuditChain(tenantId?)`.
- **Realtime:** Strictly opt-in via `realtime: { enabled: true }`. Supports `publishToTenant`, `createTenantSseResponse` (`query-token`, `bearer-header`, `none`), `: ping\n\n` heartbeats (`heartbeatIntervalMs`), and `Last-Event-ID` replay (`maxReplayBuffer`).
- **Observability & Shutdown:** `/health` and `/__astrake/health` run live `SELECT 1` probes (`200` / `503`); `/__astrake/metrics` serves JSON and Prometheus (`astrake_*`) formats; `stop()` / `shutdown()` drains cron tasks, realtime streams, and SQLite WAL checkpoints.

## Release & Validation

Always run the full CI-parity pipeline before pushing or releasing:
```bash
bun run validate
```
(`validate` executes `tools/check.ts`, `bun test --jobs=1`, `tools/build.ts`, and `bun run version:sync`.) Also run `bun run typecheck` for strict `noUncheckedIndexedAccess` verification.

**Release Steps:**
1. Update `VERSION`.
2. Run `bun run release:prep` (runs `version:sync` + `changelog`).
3. Run `bun run validate && bun run typecheck`.
4. Commit with Conventional Commits: `chore(release): bump version to X.Y.Z`.
5. Push via PR to `main` — `release.yml` handles tagging, GitHub Releases, and npm OIDC Trusted Publishing (`--provenance`). Never run `npm publish` manually.

## Safe-Change Checklist

- Preserve the slim runtime model and clean `Astrake*` API surface.
- Avoid tracking build/local files (`dist/`, `*.db`, `*.db-wal`, `*.db-shm`, `*.tgz`, `.env`).
- Use Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `ci:`).
- Never document behavior that does not exist in code.
