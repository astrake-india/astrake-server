# `@astrake/server`

[![CI](https://github.com/astrake-india/astrake-server/actions/workflows/ci.yml/badge.svg)](https://github.com/astrake-india/astrake-server/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@astrake/server.svg?style=flat)](https://www.npmjs.com/package/@astrake/server)
[![npm downloads](https://img.shields.io/npm/dm/@astrake/server.svg?style=flat)](https://www.npmjs.com/package/@astrake/server)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun_1.3.14-f9f1e1?logo=bun&logoColor=black)](https://bun.sh)

> Typed **Bun + Hono** composition toolkit for assembling complex backend applications from standard open-source tools, languages, and protocols — typed config (`astrake.config.ts`), schema-first resources (`defineResource`), REST/SSE/WebSocket routes, unified SQLite/MySQL/PostgreSQL access via `bun` `SQL`, Zod validation, `@hono/zod-openapi` introspection, `Bun.cron` scheduling, and Nodemailer SMTP.

**[Docs Index](#documentation)** · **[Open-Source Credits](./docs/CREDITS.md)** · **[AI Quick Reference](./llms.txt)** · **[Complete AI Reference](./llms-full.txt)** · **[Agent Guide](./AGENTS.md)** · **[Changelog](./CHANGELOG.md)** · **[npm](https://www.npmjs.com/package/@astrake/server)** · **[Issues](https://github.com/astrake-india/astrake-server/issues)**

---

## Purpose & No-Guarantee Notice

**Purpose:** `@astrake/server` reduces boilerplate when building complex TypeScript backends by connecting well-established open-source tools — **Bun**, **Hono**, **@hono/zod-openapi**, **Zod**, **Nodemailer**, **TypeScript**, and standard **SQLite / MySQL / PostgreSQL** engines — through one small typed configuration and resource layer.

> [!IMPORTANT]
> **No Guarantees (`MIT` "AS IS" License):** All documentation for this library lives strictly inside its public GitHub repository (`astrake-india/astrake-server`) and npm package tarball. **`@astrake/server` strictly does not guarantee any feature, security property, correctness, availability, compatibility, or production fitness itself.** Every feature is provided **"as is"** without warranty of any kind ([`LICENSE`](./LICENSE), [`docs/LEGAL.md`](./docs/LEGAL.md)). You are solely responsible for reviewing, configuring, testing, securing, and operating your own application and infrastructure.

---

## Built With (Open-Source Credits)

`@astrake/server` stands on top of these open-source projects and standards:

- **[Bun](https://bun.sh)** (`MIT`) — Runtime, native `import { SQL } from "bun"` database client, `Bun.serve`, `Bun.cron`, Web Crypto/hashers, bundler, and test runner
- **[Hono](https://hono.dev)** (`MIT`) — HTTP routing, middleware composition, CORS, and Bun WebSocket bridge
- **[@hono/zod-openapi](https://github.com/honojs/middleware)** (`MIT`) — Typed OpenAPI 3.1.0 route registration (`OpenAPIHono`, `createRoute`)
- **[Zod](https://zod.dev)** (`MIT`) — Runtime schema validation and OpenAPI schema generation (`z`)
- **[Nodemailer](https://nodemailer.com)** (`MIT-0`) — Optional SMTP transport
- **[TypeScript](https://www.typescriptlang.org)** (`Apache-2.0`) — Strict static typing and `.d.ts` generation
- **[SQLite](https://www.sqlite.org)**, **[PostgreSQL](https://www.postgresql.org)**, and **[MySQL](https://www.mysql.com)** — Underlying database engines via `bun` `SQL`

See [`docs/CREDITS.md`](./docs/CREDITS.md) for the complete attribution table and [`packages/core/package.json`](./packages/core/package.json) / [`bun.lock`](./bun.lock) for exact versions.

---

## Core Primitives

`@astrake/server` centers on three primitives plus optional `OpenAPIHono` module mounting:

| Export | Role |
|---|---|
| `defineAstrakeConfig(config)` | Type-check server configuration (`astrake.config.ts`) |
| `defineResource(schema)` | Declare a resource schema (`src/resources/*.ts` or `routes/*.ts`) |
| `initAstrakeServer(configOrPath)` | Assemble Hono routes, SQL adapter, migrations, and lifecycle handles into an `AstrakeInstance` |
| `server.mountModule(path, router, opts)` | Mount procedural `OpenAPIHono` / `Hono` sub-routers into `/__astrake/openapi.json` |

From `astrake.config.ts` and resource definitions, the runtime mounts:

- **REST CRUD** — `GET / POST /{base}/{version}/{resource}` and `GET / PUT / PATCH / DELETE /{base}/{version}/{resource}/:id`
- **Bulk operations** — `POST /{base}/{version}/{resource}/bulk` (`create`, `update`, `delete`)
- **CSV export** — `GET /{base}/{version}/{resource}/export/csv` *(when `export.csv` is enabled)*
- **Multipart upload & serving** — `multipart/form-data` on `POST` / `PUT` / `PATCH` `/{base}/{version}/{resource}` and `GET /__astrake/uploads/:filename` *(protected by default when auth is enabled; configurable via `upload.*`)*
- **Opt-in SSE & WebSocket streams** — `GET /{base}/{version}/{resource}/events` (with single-use `POST /__astrake/realtime/ticket`), and `GET /{base}/{version}/{resource}/ws` *(when `realtime: { enabled: true }`)*
- **OpenAPI 3.1.0 & minimal dev viewer** — `GET /__astrake/openapi.json` and `GET /__astrake/docs` *(enabled by default when `mode !== "production"`)*
- **Health & Metrics** — `GET /health`, `GET /__astrake/health` (`SELECT 1` check), and `GET /__astrake/metrics` (`astrake_*` JSON or Prometheus text)

---

## Quick Start

```bash
# Scaffold a project interactively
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
bun run dev         # start apps/starter
```

---

## Configuration & Usage Examples

### Database Configurations (`import { SQL } from "bun"`)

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

#### SQLite (Full Configuration Example)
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

server.realtime.broadcast("products:updated", { id: "123" });
server.realtime.publishToTenant("tenant-acme", "alerts", { message: "Stock low" });

const auditCheck = await server.database.verifyAuditChain("tenant-acme");

const reply = await server.ai?.chat({
  messages: [{ role: "user", content: "Summarize today's catalog updates" }]
});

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

## Procedural Routes & Middleware (`OpenAPIHono`)

When routes go beyond schema CRUD, mount `OpenAPIHono` or `Hono` routers via `mountModule()` during startup before dispatching requests:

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

server.mountModule("/custom", router, {
  protected: true,
  roles: ["manager", "director", "admin"],
  rateLimit: true,
  audit: { hashChain: true },
  openApiTags: ["custom"]
});
```

---

## Included Building Blocks

All helpers below are optional building blocks layered over Bun, Hono, Zod, and Nodemailer:

| Area | API Surface |
|---|---|
| Virtual / computed fields | `computed` in `defineResource()` |
| Batched relational joins | `relations` + `?include=` query parameter |
| File uploads & static serving | `file` / `file[]` with `fileOptions`, `config.upload` |
| Bulk operations | `POST /{resource}/bulk` (`create`, `update`, `delete`) |
| RFC 4180 CSV export | `GET /{resource}/export/csv` (`scope` & `visibleTo` filtering) |
| Event bus | `resource:{name}:afterCreate`, `afterUpdate`, `afterDelete`, lifecycle & DB events |
| Realtime SSE & WebSockets | `realtime.broadcast()`, `realtime.publishToTenant()`, `createTenantSseResponse()` |
| Cron scheduler (`Bun.cron`) | `schedule: [...]` in config |
| Scope & record checks | `permissions.scope`, `permissions.allow`, `permissions.allowRecord` |
| AI HTTP wrapper | `ai.complete()`, `ai.chat()`, `ai.getUsage()` (`gemini`, `openai`, `anthropic`, `kilo`, `custom`) |
| Query executor | `query.execute(descriptor, { auth, resources, database })` |
| Plain-SQL, SFE & schema diff | `astrake-server migrate [--status \| --dry-run]`, `astrake-server sfe-prep`, `astrake-server schema:diff` |
| Procedural module mounting | `mountModule(path, router, options)` + OpenAPI 3.1.0 merge |
| Rate limiting | `rateLimit` config/middleware (`trustProxy`), `MemoryRateLimitStore`, `DatabaseRateLimitStore` |
| Filtering & delta sync | `?field__gt=`, `__in`, `__like`, `?since=<ISO>` |
| Hash-chained audit & sequences | `auditHashChain`, `auditImmutable`, `verifyAuditChain()`, `database.nextSequence()`, `database.withTransaction()` |
| Policy & idempotency middlewares | `enforceSoD`, `requireThreshold`, `requireTimeWindow`, `requirePolicy`, `idempotency` |
| Health, metrics & shutdown | `/health`, `/__astrake/health`, `/__astrake/metrics`, `stop()` / `shutdown()` |

---

## Repository Shape

```text
astrake-server/
├── packages/core/        ← @astrake/server (published npm package & astrake-server CLI)
├── apps/starter/         ← @astrake-server/starter (reference Bun app)
├── tools/                ← check, build, validate, version sync, changelog scripts
├── docs/                 ← project, credits, architecture, development, releases, legal
├── llms.txt              ← concise AI agent entrypoint (bundled in npm tarball)
├── llms-full.txt         ← complete code-verified API specification (bundled in npm tarball)
└── AGENTS.md             ← consumer & monorepo AI coding agent operating guide (bundled in npm tarball)
```

---

## Documentation

All documentation for `@astrake/server` resides exclusively in this GitHub repository (no external website exists):

- [Project Overview](./docs/PROJECT.md)
- [Open-Source Credits & Attribution](./docs/CREDITS.md)
- [Recommended Agentic Project Template](./docs/PROJECT_TEMPLATE.md)
- [Architecture Guide](./docs/ARCHITECTURE.md)
- [Development Workflow](./docs/DEVELOPMENT.md)
- [Release Workflow](./docs/RELEASES.md)
- [Security Policy](./SECURITY.md)
- [Legal Notice & No-Guarantee Disclaimer](./docs/LEGAL.md)
- [Roadmap](./docs/ROADMAP.md)
- [AI Agent Guide (`AGENTS.md`)](./AGENTS.md)
- [AI Quick Reference (`llms.txt`)](./llms.txt)
- [Complete Compiler-Verified AI API Reference (`llms-full.txt`)](./llms-full.txt)

---

## CI/CD Automation

| Trigger | Workflow | Effect |
|---|---|---|
| Push to `main` or PR | [CI](./.github/workflows/ci.yml) | Install → version check → build → typecheck → full test suite (with Postgres 16) |
| PR changing `VERSION` / manifests | [Version Check](./.github/workflows/version-check.yml) | Ensures `VERSION` is the single source of truth |
| `VERSION` bump on `main` or `v*` tag | [Release](./.github/workflows/release.yml) | Build → test → changelog → tag → GitHub Release → npm OIDC Trusted Publishing (`--provenance`) |
| Weekly / push to `main` | [CodeQL](./.github/workflows/codeql.yml) | JavaScript/TypeScript security analysis |

Publishing uses **npm OIDC Trusted Publishing** (`id-token: write`, `--provenance`). See [`docs/RELEASES.md`](./docs/RELEASES.md).

---

## Contributing & Disclaimer

Contributions are welcome. Read [`AGENTS.md`](./AGENTS.md) and [`docs/DEVELOPMENT.md`](./docs/DEVELOPMENT.md) before opening a PR. By contributing, you agree your work is licensed under MIT ([`docs/LEGAL.md`](./docs/LEGAL.md)).

> `@astrake/server` strictly does not guarantee any feature and is provided **"as is"** without warranty of any kind. See [`LICENSE`](./LICENSE) and [`docs/LEGAL.md`](./docs/LEGAL.md).

## License

[MIT](./LICENSE) © 2026 [Anuvab Chakraborty](https://github.com/madlybong)
