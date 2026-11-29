# `@astrake/server` — Core Package Rule Catalog

Strict coding rules and architecture requirements for `packages/core`.

## Core Hard Rules (Non-Negotiable)

| ID | Rule | Requirement |
|---|---|---|
| C1 | **Types-First Principle** | Any change to public API capabilities or configuration options MUST define or update TypeScript types in `packages/core/src/types.ts` first. |
| C2 | **Focused Public Surface** | Export curated `Astrake*` runtime primitives, governance/validation/idempotency middlewares, auth helpers, and `@hono/zod-openapi` re-exports from `packages/core/src/index.ts`. Do not leak internal docs/UI helpers or speculative abstractions. |
| C3 | **No Heavy ORM or DI Abstractions** | Keep the runtime slim. Databases are queried via native `import { SQL } from "bun"` across SQLite, MySQL, and PostgreSQL without third-party ORMs or query builders. |
| C4 | **In-Process Scheduling Only** | Background scheduling uses the thin `Bun.cron` wrapper in `packages/core/src/scheduler.ts`. Do not add external worker pools, Redis queues, or heavy job-runner dependencies. |
| C5 | **DB Dialect Seam** | All dialect-specific SQL (DDL types, identifier quoting, connection setup, pragmas, audit tables) belongs in `packages/core/src/db.ts`. |
| C6 | **Typecheck After Meaningful Changes** | Run `bun run check` and `bun run typecheck` after every meaningful edit. Never use `as any` to bypass type errors. |

## Core Implementation Checklist

- [ ] **Auth Enforcement:** Production mode rejects `auth.mode: "disabled"` in `resolveAstrakeConfig()`.
- [ ] **Event & Audit Integrity:** CRUD mutations emit `db:transaction:*` and `resource:*` lifecycle events cleanly and preserve SHA-256 hash-chain semantics when `hashChain` is enabled.
- [ ] **Bun-Native First:** Prefer native Bun APIs (`bun` `SQL`, `Bun.cron`, `Bun.write`, `Bun.file`, `Bun.CryptoHasher`, Web Crypto) verified against `node_modules/bun-types/*.d.ts`.
