# @astrake/server

[![CI](https://github.com/astrake-india/astrake-server/actions/workflows/ci.yml/badge.svg)](https://github.com/astrake-india/astrake-server/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@astrake/server.svg?style=flat)](https://www.npmjs.com/package/@astrake/server)
[![npm downloads](https://img.shields.io/npm/dm/@astrake/server.svg?style=flat)](https://www.npmjs.com/package/@astrake/server)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun_1.3.14-f9f1e1?logo=bun&logoColor=black)](https://bun.sh)

> Slim, hardened **Bun + Hono** API framework (`v1.0.0`) — typed config (`astrake.config.ts`), schema-first resources (`defineResource`), generated REST / SSE / WebSocket endpoints, unified SQLite / MySQL / PostgreSQL engine, JWT & custom auth, SHA-256 hash-chained audit logs, governance & idempotency middlewares, OpenAPI 3.1.0 introspection, `Bun.cron` scheduling, and a multi-provider AI gateway.

**[Documentation](https://astrake.com/developers/astrake-server/)** · **[npm](https://www.npmjs.com/package/@astrake/server)** · **[Changelog](./CHANGELOG.md)** · **[AI Reference](./llms.txt)** · **[Issues](https://github.com/astrake-india/astrake-server/issues)**

---

## Overview

`@astrake/server` centers on three core primitives:

| Export | Purpose |
|---|---|
| `defineAstrakeConfig(config)` | Declare and type-check your server configuration (`astrake.config.ts`) |
| `defineResource(schema)` | Define a typed, schema-first resource |
| `initAstrakeServer(configOrPath)` | Boot the runtime — returns an `AstrakeInstance` |

From `astrake.config.ts` and resource definitions (`src/resources/*.ts` or `routes/*.ts`), `@astrake/server` generates:

- **REST CRUD** — `GET / POST /{base}/{version}/{resource}` and `GET / PUT / PATCH / DELETE /{base}/{version}/{resource}/:id`
- **Bulk operations** — `POST /{base}/{version}/{resource}/bulk` (`create`, `update`, `delete`)
- **CSV export** — `GET /{base}/{version}/{resource}/export/csv` *(when `export.csv` is enabled)*
- **File upload & serving** — `multipart/form-data` on `POST /{base}/{version}/{resource}` and sandboxed `GET /__astrake/uploads/:filename` *(configurable via `upload.serveAt`)*
- **Realtime SSE & WebSocket** — `GET /{base}/{version}/{resource}/events` and `GET /{base}/{version}/{resource}/ws` *(opt-in via `realtime: { enabled: true }`)*
- **OpenAPI 3.1.0 & Docs UI** — `GET /__astrake/openapi.json` and `GET /__astrake/docs` *(enabled by default outside `production`; merges `defineResource` + `mountModule` / `OpenAPIHono` routes)*
- **Health & Readiness probes** — `GET /health` and `GET /__astrake/health` *(live DB `SELECT 1` probe returning `200` or `503`)*
- **Telemetry Metrics** — `GET /__astrake/metrics` *(JSON & `?format=prometheus` exposing `astrake_*` counters/gauges)*

---

## Quick Start

```bash
# Scaffold a new project interactively
bunx @astrake/server init

# Or install into an existing Bun project
bun add @astrake/server
```

**Clone and run the monorepo locally:**

```bash
git clone https://github.com/astrake-india/astrake-server.git
cd astrake-server
bun install
bun run validate    # typecheck, full test suite, build, version:sync
bun run dev         # start the apps/starter reference server
```

---

## Configuration & Usage

### Database Quick-Starts (`import { SQL } from "bun"`)

#### PostgreSQL
```typescript
import { defineAstrakeConfig } from "@astrake/server";

export default defineAstrakeConfig({
  name: "my-pg-app",
  mode: "development",
  api: { base: "/api", version: "v1" },
  auth: { mode: "disabled" },
  database: {
    client: "postgresql",
    url: process.env.PG_URL ?? "postgres://postgres:postgres@localhost:5432/db",
    schema: "public",
    pool: { max: 10, idleTimeout: 30_000 },
    ssl: false
  },
  routes: { dir: "./src/resources" }
});
```

#### MySQL
```typescript
import { defineAstrakeConfig } from "@astrake/server";

export default defineAstrakeConfig({
  name: "my-mysql-app",
  mode: "development",
  api: { base: "/api", version: "v1" },
  auth: { mode: "disabled" },
  database: {
    client: "mysql",
    url: process.env.MYSQL_URL ?? "mysql://root:root@localhost:3306/db"
  },
  routes: { dir: "./src/resources" }
});
```

#### SQLite (Full Production-Ready Config)
```typescript
// astrake.config.ts
import { defineAstrakeConfig } from "@astrake/server";

export default defineAstrakeConfig({
  name: "astrake-app",
  mode: "development",
  api: { base: "/api", version: "v1" },
  database: {
    client: "sqlite",
    url: "sqlite://./astrake.db",
    autoBackup: true,
    maxRetainedBackups: 5,
    auditHashChain: true,
    pragmas: {
      journalMode: "WAL",
      busyTimeoutMs: 5000,
      synchronous: "NORMAL",
      foreignKeys: true
    }
  },
  auth: {
    mode: "jwt",
    secret: process.env.JWT_SECRET!,
    refreshSecret: process.env.JWT_REFRESH_SECRET,
    claimMapping: {
      subject: "sub",
      roles: "roles",
      tenantId: "tenant_id",
      scopes: ["companyId", "branchId"]
    }
  },
  routes: { dir: "./src/resources" },
  migrations: { dir: "./migrations/sqlite" },
  realtime: { enabled: true, heartbeatIntervalMs: 25_000, maxReplayBuffer: 100 },
  upload: { dir: "./uploads", serveAt: "/__astrake/uploads" },
  ai: {
    source: "static",
    provider: "gemini",
    apiKey: process.env.GEMINI_API_KEY!,
    tokenTracking: true
  },
  schedule: [
    {
      name: "daily-report",
      cron: "0 8 * * *",
      handler: async (_ctx) => { /* ... */ }
    }
  ],
  rateLimit: { enabled: true, max: 100, windowMs: 60_000, store: "memory" },
  multiTenancy: { enabled: true, tenantIdField: "tenant_id" }
});
```

### Resource Schema (`defineResource`)

```typescript
// src/resources/products.ts
import { defineResource } from "@astrake/server";

export default defineResource({
  resource: "products",
  fields: {
    name:           { type: "string",  required: true, searchable: true, sortable: true },
    price:          { type: "number",  required: true, filterable: true, sortable: true },
    image:          { type: "file",    fileOptions: { accept: ["image/*"], maxSize: "10MB" } },
    category_id:    { type: "string",  filterable: true },
    tenant_id:      { type: "string",  filterable: true },
    internal_notes: { type: "string",  visibleTo: ["admin"] },
    createdAt:      { type: "string",  readOnly: true }
  },
  computed: {
    display_price: { type: "string", resolve: async (r) => `$${r.price}` }
  },
  relations: {
    category: { resource: "categories", foreignKey: "category_id", type: "belongsTo" }
  },
  audit: { hashChain: true },
  bulk: { transactional: true },
  export: { csv: { maxRows: 5000 } },
  permissions: {
    roles: ["user", "admin"],
    scope: { field: "tenant_id" },
    allowRecord: (auth, record) => record.tenant_id === auth.scope?.tenant_id || auth.roles?.includes("admin") === true
  }
});
```

### Runtime Entry Point

```typescript
// src/index.ts
import { initAstrakeServer } from "@astrake/server";

const server = await initAstrakeServer("./astrake.config.ts");

// Realtime broadcast (global or tenant-isolated)
server.realtime.broadcast("products:updated", { id: "123" });
server.realtime.publishToTenant("tenant-acme", "alerts", { message: "Stock low" });

// Verify tamper-evident SHA-256 audit hash chain
const auditCheck = await server.database.verifyAuditChain("tenant-acme");

// AI gateway
const reply = await server.ai?.chat({
  messages: [{ role: "user", content: "Summarize today's catalog updates" }]
});

// Structured query executor
const queryResult = await server.query.execute(
  { resource: "products", filters: [{ field: "price", operator: "gt", value: 100 }] },
  { resources: server.resources, database: server.database }
);

const bunServer = Bun.serve({
  port: server.config.server.port,
  fetch: server.fetch,
  websocket: server.websocket
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    bunServer.stop(true);
    await server.stop();
    process.exit(0);
  });
}
```

---

## Procedural Routes, Governance & OpenAPI Introspection

When endpoints go beyond resource CRUD, mount typed `OpenAPIHono` (or `Hono`) routers via `mountModule()` during startup before dispatching requests:

```typescript
import {
  OpenAPIHono,
  z,
  validate,
  idempotency,
  enforceSoD,
  requireThreshold,
  getPrincipal,
  AstrakeHttpError,
  type AstrakeHonoVariables
} from "@astrake/server";

const router = new OpenAPIHono<{ Variables: AstrakeHonoVariables }>();

router.post(
  "/approve",
  idempotency({ store: "database", required: true }),
  enforceSoD((c) => c.req.header("x-creator-id")),
  requireThreshold({
    getValue: async (c) => Number(c.req.header("x-amount") ?? 0),
    tiers: [
      { maxAmount: 10_000, roles: ["manager"] },
      { maxAmount: 100_000, roles: ["director", "admin"] }
    ]
  }),
  validate({ json: z.object({ query: z.string() }) }),
  async (c) => {
    const user = getPrincipal(c);
    const data = c.var.valid?.json as { query: string };

    if (data.query === "error") {
      throw new AstrakeHttpError(400, "BAD_QUERY", "Invalid procedural query");
    }

    return c.var.ok({ result: "Approved", actor: user.subject });
  }
);

// Automatically merges routes into /__astrake/openapi.json and inherits rate limiting
server.mountModule("/custom", router, {
  protected: true,
  roles: ["manager", "director", "admin"],
  rateLimit: true,
  audit: { hashChain: true },
  openApiTags: ["custom"]
});
```

---

## Runtime Stack

| Concern | Technology |
|---|---|
| Runtime | Bun `1.3.14+` |
| HTTP & OpenAPI | Hono `^4.9.7`, `@hono/zod-openapi` `^1.6.3`, Zod `^4.6.7` |
| Language | TypeScript `^5.9.3` (strict mode) |
| Database | SQLite, MySQL, PostgreSQL via native `import { SQL } from "bun"` |
| Auth | Static token · HS256 JWT (constant-time signature verify, rotation & claim mapping) · Custom verifier |
| Realtime | In-process SSE + WebSocket pub/sub (`publishToTenant`, `bearer-header`/`query-token`, `: ping\n\n` heartbeats, `Last-Event-ID` replay) |
| Scheduling | Native `Bun.cron` (`schedule` DSL, retry & `_astrake_cron_log`) |
| Email & AI | Nodemailer `^10.0.9` · Gemini / OpenAI / Anthropic / Kilo / custom gateway |

---

## Capabilities

| Feature | API Surface |
|---|---|
| Computed / virtual fields | `computed` in `defineResource()` |
| Relational joins (batched) | `relations` + `?include=` query parameter |
| Sandboxed file upload & serving | `file` / `file[]` with `fileOptions`, `config.upload` |
| Bulk operations | `POST /{resource}/bulk` (`create`, `update`, `delete`) |
| RFC 4180 CSV export | `GET /{resource}/export/csv` (with `scope` & `visibleTo` redaction) |
| Typed & namespaced event bus | `resource:{name}:afterCreate`, `afterUpdate`, `afterDelete` |
| Realtime broadcast & isolation | `realtime.broadcast()`, `realtime.publishToTenant()`, `createTenantSseResponse()` |
| Declarative cron scheduler | `schedule: [...]` in config |
| Scope & record policies | `permissions.scope`, `permissions.allow`, `permissions.allowRecord` |
| AI provider gateway | `ai.complete()`, `ai.chat()`, `ai.getUsage()` |
| Structured query executor | `query.execute(descriptor, { auth, resources, database })` |
| File & SFE SQL migrations | `astrake-server migrate [--status \| --dry-run]`, `astrake-server sfe-prep` |
| Procedural module mounting | `mountModule(path, router, options)` + OpenAPI 3.1.0 merge |
| Rate limiting & security headers | `rateLimit` config/middleware, `DatabaseRateLimitStore`, `X-RateLimit-*` |
| Advanced filtering & delta sync | `?field__gt=`, `__in`, `__like`, `?since=<ISO>` |
| SHA-256 hash-chained audit ledger | `auditHashChain`, `audit: { hashChain: true }`, `verifyAuditChain()` |
| Governance & idempotency | `enforceSoD`, `requireThreshold`, `requireTimeWindow`, `requirePolicy`, `idempotency` |
| Observability & graceful drain | `/health`, `/__astrake/health`, `/__astrake/metrics`, `stop()` / `shutdown()` |

---

## Repository Shape

```text
astrake-server/
├── packages/core/        ← @astrake/server (published npm package & CLI)
├── apps/starter/         ← @astrake-server/starter (reference Bun app)
├── tools/                ← check, build, validate, version sync, changelog scripts
├── docs/                 ← project overview, architecture, dev, releases, template, legal
├── llms.txt              ← concise AI agent context (bundled in npm tarball)
├── llms-full.txt         ← complete API & runtime specification (bundled in npm tarball)
└── AGENTS.md             ← repository & parent-app coding agent operating guide
```

---

## Documentation

- [Project Overview](./docs/PROJECT.md)
- [Recommended Agentic Project Template](./docs/PROJECT_TEMPLATE.md)
- [Architecture Guide](./docs/ARCHITECTURE.md)
- [Development Workflow](./docs/DEVELOPMENT.md)
- [Release Workflow](./docs/RELEASES.md)
- [Security Policy](./SECURITY.md)
- [AI Agent Operating Guide](./AGENTS.md)
- [Full AI API Reference & Migration Guide](./llms-full.txt)
- [Legal Notice & Disclaimer](./docs/LEGAL.md)
- [Roadmap](./docs/ROADMAP.md)

---

## CI/CD Automation

| Trigger | Workflow | Effect |
|---|---|---|
| Push to `main` or PR | [CI](./.github/workflows/ci.yml) | Install → version verify → build → typecheck → full test suite (with Postgres 16) |
| PR changing `VERSION` / manifests | [Version Check](./.github/workflows/version-check.yml) | Ensures `VERSION` is the single source of truth |
| `VERSION` bump on `main` or `v*` tag | [Release](./.github/workflows/release.yml) | Build → test → changelog → tag → GitHub Release → npm OIDC Trusted Publishing (`--provenance`) |
| Weekly / push to `main` | [CodeQL](./.github/workflows/codeql.yml) | JavaScript/TypeScript security analysis |

Publishing uses **npm OIDC Trusted Publishing** (`id-token: write`, `--provenance`) — no long-lived `NPM_TOKEN` secret is required. See [docs/RELEASES.md](./docs/RELEASES.md).

---

## Contributing & Disclaimer

Contributions are welcome. Read [AGENTS.md](./AGENTS.md) and [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md) before opening a PR. By contributing, you agree your work is licensed under MIT ([docs/LEGAL.md](./docs/LEGAL.md)).

> `@astrake/server` is provided **"as is"** without warranty of any kind. See [docs/LEGAL.md](./docs/LEGAL.md) for the full disclaimer.

## License

[MIT](./LICENSE) © 2026 [Anuvab Chakraborty](https://github.com/madlybong)
