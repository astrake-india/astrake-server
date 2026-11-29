# `@astrake/server` — Reference App Rule Catalog

Rules for modifying the starter reference application under `apps/starter` (`@astrake-server/starter`).

## Reference App Hard Rules

| ID | Rule | Requirement |
|---|---|---|
| R1 | **Demonstrate-Only Scope** | Keep `apps/starter` concise and focused on demonstrating `@astrake/server` capabilities (config, resources, procedural `OpenAPIHono` routes, migrations, tests). Do not add proprietary business logic or heavy external integrations. |
| R2 | **Git-Ignored DB Safety** | Never commit SQLite database files or WAL sidecars (`*.db`, `*.db-wal`, `*.db-shm`, `*.sqlite*`) or `.env` secrets. |
| R3 | **Framework-Sourced** | Import primitives from `@astrake/server` (`workspace:*`). Do not duplicate built-in CRUD or auth middleware. |

## Starter Layout & Resource Checklist

- Config files live at `apps/starter/astrake.config.ts`, `apps/starter/astrake.mysql.config.ts`, and `apps/starter/astrake.pg.config.ts`.
- Declarative resources live under `apps/starter/src/resources/` (`todos.ts`, `tags.ts`, `todo_tags.ts`).
- Custom procedural routes live under `apps/starter/src/routes/` (`custom.ts`).
- Resource definitions declare top-level `fields: { ... }` (with `fileOptions` for `file` / `file[]`) and optional `computed`, `relations`, `audit`, `bulk`, `export`, `auth: { mode }`, `permissions: { roles?: string[], allow?, allowRecord?, scope? }`, and `rateLimit`.
