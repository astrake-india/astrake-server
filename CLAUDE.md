# Claude Code Instructions — `@astrake/server`

## Primary Sources of Truth

- **`AGENTS.md`:** Consumer vs monorepo contributor rules, Release Gate Rule, validation & OIDC release workflow.
- **`llms-full.txt`:** 100% compiler-verified signatures, config/resource contracts, HTTP envelopes, DB methods, and defaults.
- **`docs/CREDITS.md` & `docs/LEGAL.md`:** Upstream open-source tools (Bun, Hono, `@hono/zod-openapi`, Zod, Nodemailer, TypeScript) and strict "as-is, no guarantees" license terms.
- All documentation stays strictly inside https://github.com/astrake-india/astrake-server (do not reference external documentation websites).

## Verification Commands

- `bun run validate` — CI-parity pipeline (`check` → `bun test --jobs=1` → `build` → `version:sync`)
- `bun run typecheck` — Strict TypeScript check (`noUncheckedIndexedAccess` on core)
- `bun test --jobs=1` — Sequential test suite (SQLite + PostgreSQL tests when `TEST_PG_URL` is configured in `.env`)

## Core Conventions

1. **Composition Over Bloat:** Keep `@astrake/server` as a slim typed composition layer over `bun` `SQL`, `Hono`, `OpenAPIHono`, `Zod`, `Bun.cron`, and `Nodemailer`. Never add external ORMs or external job queues.
2. **Canonical `1.0.x` Naming:** Use `astrake.config.ts`, `defineAstrakeConfig`, `defineResource`, `initAstrakeServer`, `AstrakeDatabase`, `AstrakeHttpError`, `/__astrake/*`, `astrake_*`, and `astrake-server` CLI exclusively.
3. **Types-First & Strict TS:** Edit `packages/core/src/types.ts` before changing public surfaces. Check `node_modules/bun-types/*.d.ts` before using `bun:*` APIs; never use `as any`.
4. **Database Parity:** Keep SQLite, MySQL, and PostgreSQL working equally through `import { SQL } from "bun"` inside `packages/core/src/db.ts`.
5. **Procedural Routes:** Use `new OpenAPIHono<{ Variables: AstrakeHonoVariables }>()`, `validate()`, `c.var.ok/list/created/noContent/fail`, `AstrakeHttpError`, `c.var.db.page()`, and `server.mountModule()`.
6. **Commits & Releases:** Use Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `ci:`). Update `llms-full.txt`, `llms.txt`, `README.md`, and `docs/*` alongside any public API changes. Never run `npm publish` manually.
