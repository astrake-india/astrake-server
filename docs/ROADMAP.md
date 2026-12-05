# Roadmap — `@astrake/server`

## Shipped in `0.3.0 – 0.9.1` (Legacy `@astrake/lumora-server`)

- **LS-1 – LS-11:** Computed fields, batched relational joins (`?include=`), multipart uploads, transactional bulk ops, RFC 4180 CSV export, namespaced events, realtime broadcast, `Bun.cron` scheduler, scoped permissions, AI HTTP adapter, and programmatic query executor
- **LP-01 – LP-05:** SFE embedded migrations (`sfe-prep`), SQLite auto-backup helper, production `blockDestructive`, JWT `afterVerify`, and opt-in realtime routes
- **RFC-01 – RFC-10:** Custom auth mode + JWT refresh rotation & `claimMapping`, SQLite WAL pragmas + `VACUUM INTO` backups, global `mountModule` rate-limit inheritance & response headers, SHA-256 hash-chained audit table helper (`verifyAuditChain`), tenant-isolated realtime with `: ping` heartbeats & `Last-Event-ID` replay, `OpenAPIHono` OpenAPI 3.1.0 merging, policy middlewares (`requirePolicy`, `enforceSoD`, `requireThreshold`, `requireTimeWindow`), `?since=` delta sync & `idempotency()`, `/health` & Prometheus `/__astrake/metrics`, and graceful `stop()` drain
- **`0.9.1`:** npm OIDC Trusted Publishing (`--provenance`)

## Shipped in `1.0.0 – 1.0.2` (`@astrake/server` Migration, Docs Restructure & Production Hardening)

- **`1.0.0` Permanent Cutover & Code Fixes:** Transferred repository to `astrake-india/astrake-server`, retired all `Lumora` legacy symbols/routes/tables/binaries, standardized on `astrake.config.ts`, `astrake-server` CLI, `/__astrake/*` system endpoints, `astrake_*` Prometheus metrics, `_astrake_cron_log`, and `_astrake_rate_limits`; added SSE `bearer-header` mode and auth checks on SSE/WS routes, `scope` / `immutable` / `allowRecord` / `visibleTo` parity across `/bulk` and CSV export, sandbox headers on upload serving, `crypto.timingSafeEqual` on token/HMAC checks, `query.execute()` operator/include fixes, `scheduler` retry error propagation, Zod v4 `.issues` parsing, `NaN`-safe pagination, HTML escaping in Docs UI, three-client SQL parity (`sqlite`/`mysql`/`postgresql`), and Windows `sqlite-backup` fix.
- **`1.0.1` GitHub-Only Docs, Open-Source Attribution & 100% AI Context:** Removed external website links so docs stay strictly inside GitHub, added [`CREDITS.md`](./CREDITS.md), strengthened the explicit as-is/no-guarantee notice, expanded `llms-full.txt` to 100% public API coverage, split `AGENTS.md` into consumer and contributor guides, upgraded CLI AI scaffolding, and bundled `LICENSE` and `CREDITS.md` in the npm package tarball.
- **`1.0.2` Transactional Hooks, Security Defaults & Runtime Hardening:** Fixed `validatePayload()` applying defaults on `PATCH`, wrapped CRUD/bulk mutations & audits in transactions with PostgreSQL `FOR UPDATE` locking and `onCommit` callbacks, implemented `writeOnly`/`encrypted` (AES-256-GCM)/`createOnly`/`decimal` (`NUMERIC(p,s)`), added `pg_advisory_xact_lock` + opt-in `_audit_logs` immutability triggers, `trustProxy` real-IP rate limiting, protected uploads with extension/size defaults, scheduler service injection + IANA `timezone`, WS `allowClientPublish: false`, single-use SSE tickets, mandatory finite JWT `exp`, `schema:diff` CLI, `nextSequence()`, and bumped `hono`/`nodemailer` with 0 `bun audit` advisories.

---

## Potential Future Areas (No Commitment / No Guarantee)

- Expanded docs viewer beyond the minimal dev HTML page
- Parameterized query bindings across remaining dynamic SQL builders (`db.ts`, `middleware.ts`, `rate-limit.ts`)
- Expanded CLI scaffolding templates

## Architectural Guardrails

- Keep `@astrake/server` slim and focused on config + schema-first resources + `OpenAPIHono` modules
- Do not introduce heavy ORMs or external queue/worker systems
- Maintain SQLite, MySQL, and PostgreSQL support through `import { SQL } from "bun"` inside `packages/core/src/db.ts`
