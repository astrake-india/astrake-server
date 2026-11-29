# GitHub Copilot Instructions for `@astrake/server`

## Project Identity & Scope
`@astrake/server` is a typed Bun + Hono composition toolkit (`1.0.x`) built over open-source tools (Bun, Hono, `@hono/zod-openapi`, Zod, Nodemailer, TypeScript, SQLite/PostgreSQL/MySQL). All official documentation stays strictly inside https://github.com/astrake-india/astrake-server, and the software is provided "as is" without feature guarantees (`LICENSE`, `docs/LEGAL.md`).

## Canonical References (Read First)
- **[AGENTS.md](../AGENTS.md)** — Consumer & monorepo agent workflows, Release Gate Rule, and API invariants
- **[llms-full.txt](../llms-full.txt)** — Complete source-verified TypeScript signatures and runtime behavior
- **[docs/CREDITS.md](../docs/CREDITS.md)** — Upstream open-source project attributions and licenses

## Core Conventions
1. **Keep It Slim:** Compose built-in Bun, Hono, `@hono/zod-openapi`, Zod, and `bun` `SQL` primitives rather than adding external ORMs, DI frameworks, or external job queues.
2. **Exact Config & Resource Keys:** Config uses `name`, `mode`, `api: { base, version }`, `database`, `auth`, `routes`, `migrations`, `realtime`; resources put fields under `fields: { ... }`, file rules in `fileOptions`, `permissions.roles: string[]`, and lowercase `updateMethod`.
3. **Three-Client DB Parity:** Keep SQLite, MySQL, and PostgreSQL supported through `import { SQL } from "bun"` in `packages/core/src/db.ts`.
4. **Procedural Modules:** Use `OpenAPIHono<{ Variables: AstrakeHonoVariables }>()`, `validate()`, `c.var.ok/list/created/noContent/fail`, `AstrakeHttpError`, `c.var.db.page()`, and `mountModule()`.
5. **Validation & Releases:** Use Conventional Commits and verify with `bun run validate && bun run typecheck`. Update `llms-full.txt`, `llms.txt`, `README.md`, and `docs/*` whenever public contracts change.
