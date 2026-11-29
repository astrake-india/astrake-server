# GitHub Copilot Instructions for `@astrake/server`

## Project Identity
`@astrake/server` is a slim, typed Bun + Hono API framework (`v1.0.0`) providing config-first (`astrake.config.ts`) and schema-first (`defineResource`) REST, SSE, WebSocket, OpenAPI 3.1.0, auth, audit logging, and procedural `OpenAPIHono` module capabilities.

## Canonical References
Always align with the repository's primary guides:
- **[AGENTS.md](../AGENTS.md)** — Agentic workflow, Release Gate Rule, and architectural constraints
- **[llms-full.txt](../llms-full.txt)** — Complete compiler-verified TypeScript contracts and runtime API

## Core Coding Conventions

1. **Keep It Slim:** Prefer lightweight Bun + Hono runtime solutions. Do not add external ORMs, heavy DI frameworks, or background worker queues.
2. **Schema-First Resources:** Place fields directly under `fields: { ... }` in `defineResource()`. Use `fileOptions` for `file` / `file[]` fields, `permissions.roles` as `string[]`, `auth: { mode }`, and lowercase `updateMethod`.
3. **Public API Surface:** Import framework primitives (`defineAstrakeConfig`, `defineResource`, `initAstrakeServer`, governance/idempotency middlewares, `OpenAPIHono`, `createRoute`, `z`) from `@astrake/server` (`packages/core/src/index.ts`).
4. **Configuration Shape:** Expect `name`, `mode`, `api: { base, version }`, `database`, `auth`, `routes`, `migrations`, `realtime`. Never use legacy `db:`, `auth.type:`, or root `base:`.
5. **Three-Client Database Parity:** Keep SQLite, MySQL, and PostgreSQL equally supported via `import { SQL } from "bun"` in `packages/core/src/db.ts`.
6. **Realtime Opt-In:** SSE (`/events`) and WebSocket (`/ws`) routes mount only when `realtime: { enabled: true }`.
7. **Procedural Routes:** Use `OpenAPIHono<{ Variables: AstrakeHonoVariables }>()`, `validate()`, `idempotency()`, governance middlewares, `c.var.ok/list/created/noContent/fail`, `AstrakeHttpError`, and `c.var.db.page()`.
8. **Auth & Migrations Safety:** `auth.mode: "disabled"` is blocked in `production`. Production defaults to `migrations.mode: "strict"` and `migrations.blockDestructive: true`.
9. **Commits & Validation:** Use Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `ci:`) and verify with `bun run validate` and `bun run typecheck`.
