# `@astrake/server` Agent Guide

Operating instructions for AI coding agents working either **(A) in applications consuming `@astrake/server`** or **(B) inside the `astrake-server` monorepo**.

> **Documentation Scope & No-Guarantee Notice:** All official documentation lives strictly inside https://github.com/astrake-india/astrake-server (no external docs website exists). `@astrake/server` composes standard open-source tools (**Bun**, **Hono**, **`@hono/zod-openapi`**, **Zod**, **Nodemailer**, **TypeScript**, and **SQLite / PostgreSQL / MySQL** — see [`docs/CREDITS.md`](./docs/CREDITS.md)) and **strictly does not guarantee any feature itself** ([`LICENSE`](./LICENSE), [`docs/LEGAL.md`](./docs/LEGAL.md)).

---

## Part A — For Agents Building Consumer Applications (`@astrake/server`)

### 1. Where to Read Verified Contracts First
Before writing or editing application code, inspect the files bundled directly inside your installed package:
- `node_modules/@astrake/server/llms-full.txt` — 100% compiler-verified signatures, defaults, HTTP routes, SQL tables, and exports
- `node_modules/@astrake/server/llms.txt` — Quick reference and canonical examples
- `node_modules/@astrake/server/CREDITS.md` & `LICENSE` — Upstream open-source tools and warranty terms

Never guess config keys, export names, or legacy `Lumora*` APIs from memory.

### 2. Core Workflow & File Separation
Keep consumer apps cleanly separated:
1. `astrake.config.ts` — `defineAstrakeConfig({ name, mode, api, auth, database, routes, migrations, ... })`.
2. `src/resources/*.ts` — Declarative `defineResource({ resource, fields, ... })` schemas.
3. `src/routes/*.ts` — Procedural `new OpenAPIHono<{ Variables: AstrakeHonoVariables }>()` routers mounted at boot via `server.mountModule(...)` before `Bun.serve(...)`.
4. `src/services/*.ts` — Domain logic & external integrations invoked from routes or hooks.
5. `migrations/*.sql` — Plain SQL (`YYYYMMDD_NNN_description.sql`), managed with `bunx astrake-server migrate [--status | --dry-run]`, `bunx astrake-server sfe-prep`, and `bunx astrake-server schema:diff`.

### 3. Strict Consumer API Rules (`1.0.x`)
- **Config keys:** Top-level uses `name`, `mode`, `api: { base, version }`, `database: { client, url }`, `auth: { mode }`, `routes: { dir }`. Never emit `db:`, `auth.type:`, or root `base:`.
- **Resource schema:** Put fields directly under `fields: { ... }`. Use `fileOptions: { accept, maxSize, maxCount, public }`, `permissions.roles: string[]`, `auth: { mode: "inherit" | "public" | "protected" }`, and lowercase `updateMethod: "put" | "patch" | "both"`. Hooks run inside a transaction (`transactional !== false`) with `HookContext` passed to `before*` and as the 2nd parameter to `after*(record, ctx)`.
- **Procedural routes:** Validate with `validate({ json, query, params })` or `createRoute`, read validated inputs from `c.var.valid`, return `c.var.ok()`, `c.var.list()`, `c.var.created()`, `c.var.noContent()`, or `c.var.fail()`, throw `AstrakeHttpError` for HTTP errors, and paginate custom SQL lists with `c.var.db.page(fragment, opts)`.
- **Security & ops responsibility:** `auth.mode: "disabled"` fails in `production`, and helpers like `permissions`, `rateLimit`, `idempotency`, `auditHashChain`, `enforceSoD`, `requireThreshold`, `requireTimeWindow`, and `requirePolicy` must be explicitly wired and tested for your own domain requirements.

---

## Part B — For Agents Contributing to the `astrake-server` Monorepo

### 1. Mission & Repository Layout
- **One published package:** `packages/core` → `@astrake/server` (CLI binary: `astrake-server`)
- **One reference app:** `apps/starter` → `@astrake-server/starter`
- **Documentation & AI context:** `README.md`, `llms.txt`, `llms-full.txt`, `AGENTS.md`, `CLAUDE.md`, `.cursorrules`, `.github/copilot-instructions.md`, `.agents/*`, `docs/*`, `CHANGELOG.md`, `SECURITY.md`

Prefer extending existing runtime modules over adding external ORMs, DI containers, external worker queues, or website links. Keep all documentation strictly self-contained inside this GitHub repository.

### 2. Standard Change Pattern
1. Update shared TypeScript contracts in `packages/core/src/types.ts` first if any public API changes.
2. Update implementation modules (`packages/core/src/runtime.ts`, `db.ts`, etc.).
3. Update or demonstrate usage in `apps/starter/`.
4. Add or update tests under `packages/core/test/` or `apps/starter/tests/`.
5. Update `llms-full.txt`, `llms.txt`, `README.md`, `docs/*`, and AI adapters in the same PR so zero documentation drift occurs.

### 3. Monorepo Hard Rules
1. **Three-Environment Parity:**
   - **Local:** `bun test --jobs=1` runs all 38+ test files including PostgreSQL integration tests (`pg-*.test.ts`) when `TEST_PG_URL` is configured in `.env`.
   - **CI Pull Request (`ci.yml`):** GitHub Actions with PostgreSQL 16 service container (`TEST_PG_URL=postgres://astrake_test:astrake_test@localhost:5432/astrake_test`).
   - **CI Release (`release.yml`):** Triggers on `VERSION` bump on `main` or `v*` tag push; publishes via **npm OIDC Trusted Publishing** (`--provenance`).
2. **Release Gate Rule:** Any commit touching `packages/core/src/db.ts`, `packages/core/test/pg-*.test.ts`, `.github/workflows/*.yml`, or `bun-types` boundaries MUST go through a feature branch + Pull Request with green CI before merging to `main`.
3. **Type-First Research Rule:** Before calling native `bun:*` APIs (`SQL`, `Bun.serve`, `Bun.cron`, `Bun.CryptoHasher`, etc.), read the exact declarations in `node_modules/bun-types/*.d.ts`. Never guess signatures or silence errors with `as any`.
4. **Database Dialect Seam:** Keep SQLite, MySQL, and PostgreSQL dialect differences (`quoteId`, placeholders, DDL) isolated inside `packages/core/src/db.ts` (and dialect-aware helpers in `ai.ts`, `email.ts`, `rate-limit.ts`).
5. **Scratch File Policy:** Place temporary scripts only in `tools/scratch/` (git-ignored) and remove them before committing. Never commit `dist/`, `*.db`, `*.db-wal`, `*.db-shm`, `*.tgz`, or `.env`.

### 4. Validation & Release Commands
Run the full CI-parity pipeline before pushing or opening a PR:
```bash
bun run validate && bun run typecheck
```
(`validate` runs `tools/check.ts`, `bun test --jobs=1`, `tools/build.ts`, and `bun run version:sync`.)

**Release workflow:**
1. Update root `VERSION`.
2. Run `bun run release:prep` (`version:sync` + `changelog`).
3. Run `bun run validate && bun run typecheck`.
4. Commit with Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `ci:`) and open a PR to `main`.
5. Merge after green CI — `.github/workflows/release.yml` creates the tag, GitHub Release, and publishes to npm with `--provenance`. Never run `npm publish` manually.
