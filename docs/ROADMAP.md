# Roadmap — `@astrake/server`

## Shipped in v0.3.0 – v0.9.1 (Legacy `@astrake/lumora-server`)

- **LS-1 – LS-11:** Computed fields, batched relational joins (`?include=`), multipart uploads, transactional bulk ops, RFC 4180 CSV export, namespaced events, realtime broadcast, `Bun.cron` scheduler, scoped permissions, AI provider gateway, and structured query executor
- **LP-01 – LP-05:** SFE embedded migrations (`sfe-prep`), SQLite auto-backup, production `blockDestructive`, JWT `afterVerify`, and opt-in realtime routes
- **RFC-01 – RFC-10:** Custom auth mode + JWT refresh rotation & `claimMapping`, SQLite WAL pragmas + `VACUUM INTO` backups, global `mountModule` rate-limit inheritance & security headers, SHA-256 hash-chained audit ledger (`verifyAuditChain`), tenant-isolated realtime with `: ping` heartbeats & `Last-Event-ID` replay, `OpenAPIHono` OpenAPI 3.1.0 merging, governance middlewares (`requirePolicy`, `enforceSoD`, `requireThreshold`, `requireTimeWindow`), `?since=` delta sync & `idempotency()`, deep `/health` & Prometheus `/__astrake/metrics`, and graceful `stop()` drain
- **v0.9.1:** npm OIDC Trusted Publishing (`--provenance`)

## Shipped in v1.0.0 (`@astrake/server` Permanent Cutover & Hardening)

- **Canonical `@astrake/server` Cutover:** Transferred repository to `astrake-india/astrake-server`, retired all `Lumora` legacy symbols/routes/tables/binaries, standardized on `astrake.config.ts`, `astrake-server` CLI, `/__astrake/*` system endpoints, `astrake_*` Prometheus metrics, `_astrake_cron_log`, and `_astrake_rate_limits`
- **P0 Security & Correctness Hardening:** Implemented SSE `bearer-header` mode and fail-closed SSE/WS auth + permissions checks; enforced `permissions.scope`, `immutable`, `allowRecord`, `writeAudit`, and `visibleTo` across `/bulk`, mutations, and CSV export; added sandbox CSP + attachment headers on upload serving; enforced `crypto.timingSafeEqual` on tokens/HMAC signatures; fixed `query.execute()` `field__op` filtering and batched includes; fixed `scheduler.ts` retry error rethrow for `onError` and failed cron logs; added Zod v4 `.issues` validation support, `NaN`-safe pagination, and HTML escaping in Docs UI
- **P1 Three-Client DB Parity:** Fixed MySQL `AUTO_INCREMENT` cron log DDL and `VARCHAR(255)` indexing; made `ai.ts`, `email.ts`, and `DatabaseRateLimitStore` compatible with SQLite, MySQL, and PostgreSQL; moved Gemini API key to `x-goog-api-key` header and merged multi-system prompts

---

## Upcoming

- Richer interactive OpenAPI / docs UI beyond the minimal dev viewer
- Parameterized query bindings across all `db.ts`, `middleware.ts`, and `rate-limit.ts` paths
- Configurable trusted-proxy header extraction for `rateLimit()`
- Expanded CLI scaffolding templates and Administrator UI metadata hooks

## Architectural Guardrails

- Keep `@astrake/server` slim and focused on config + schema-first resources + `OpenAPIHono` modules
- Do not introduce heavy ORMs or external queue/worker systems
- Maintain SQLite, MySQL, and PostgreSQL parity through `import { SQL } from "bun"` in `packages/core/src/db.ts`
