# `@astrake/server` — Database Layer Rule Catalog

## DB Engine Rules

| ID | Rule | Description |
|---|---|---|
| D1 | **Three-Client Model** | `@astrake/server` supports exactly three DB clients via `import { SQL } from "bun"`: `sqlite`, `mysql`, and `postgresql`. Adding a fourth adapter requires explicit design approval. |
| D2 | **Dialect Seam** | All dialect-specific SQL (DDL types, identifier quoting, connection options, pragmas) MUST stay inside `packages/core/src/db.ts`. Do not scatter raw dialect branching into `runtime.ts`, `migrations.ts`, or resource files. |
| D3 | **No ORM** | Do not introduce third-party ORMs or query builders. |
| D4 | **PostgreSQL Schema Isolation** | PostgreSQL `search_path` is set via the startup `connection: { search_path: schema }` option in `new SQL(url, options)` (`packages/core/src/db.ts`), verified in `node_modules/bun-types/`. |
| D5 | **Backward Compatibility** | Changes to `AstrakeDatabase` public methods must preserve SQLite, MySQL, and PostgreSQL behavior. |
| D6 | **Read `bun-types` Before Writing Native API Code** | Before writing code calling `new SQL(...)` or any `bun:*` API, inspect `node_modules/bun-types/*.d.ts` directly. Never rely on memory or external snippets. |
