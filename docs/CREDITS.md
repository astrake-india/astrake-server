# Open-Source Credits & Attribution — `@astrake/server`

`@astrake/server` exists to make it easier to assemble complex backend applications using a standard set of open-source tools, languages, database engines, and specifications. It does not reinvent the underlying HTTP router, runtime, validator, SQL drivers, SMTP transport, or protocol standards — it provides a typed composition layer (`defineAstrakeConfig`, `defineResource`, `initAstrakeServer`, and `mountModule`) over them.

All repository and usage documentation lives strictly inside the public GitHub repository: https://github.com/astrake-india/astrake-server

---

## Core Runtime, Language & Direct Dependencies

Verified directly from [`package.json`](../package.json) and [`packages/core/package.json`](../packages/core/package.json):

| Project / Package | License | Upstream Link | Role in `@astrake/server` |
|---|---|---|---|
| **Bun** | MIT | https://bun.sh | JavaScript/TypeScript runtime, built-in `bun` `SQL` client (`sqlite`, `mysql`, `postgresql`), `Bun.serve`, `Bun.cron`, `Bun.CryptoHasher`, bundler, and test runner |
| **`bun-types`** | MIT | https://github.com/oven-sh/bun | Official TypeScript type declarations for native `bun` APIs |
| **Hono** | MIT | https://hono.dev | HTTP routing, request/response context (`Context`, `Hono`), CORS middleware, and `hono/bun` WebSocket adapter |
| **`@hono/zod-openapi`** | MIT | https://github.com/honojs/middleware | `OpenAPIHono`, `createRoute`, and Zod-backed OpenAPI route introspection |
| **Zod** | MIT | https://zod.dev | Runtime schema validation (`z`, `safeParse`, Zod `.issues`) and OpenAPI schema metadata |
| **Nodemailer** | MIT-0 | https://nodemailer.com | Optional SMTP email transport in `createEmailService()` |
| **`@types/nodemailer`** | MIT | https://github.com/DefinitelyTyped/DefinitelyTyped | TypeScript type definitions for Nodemailer (devDependency) |
| **TypeScript** | Apache-2.0 | https://www.typescriptlang.org | Strict static type-checking and `.d.ts` declaration generation |

---

## Supported Database Engines & Open Standards

| Technology / Specification | License / Stewardship | Link | Role in `@astrake/server` |
|---|---|---|---|
| **SQLite** | Public Domain | https://www.sqlite.org | Embedded SQL engine accessed via `import { SQL } from "bun"` (`WAL`, `VACUUM INTO` backups) |
| **PostgreSQL** | PostgreSQL License | https://www.postgresql.org | Client/server SQL engine accessed via `import { SQL } from "bun"` (`search_path`, pooling, TLS) |
| **MySQL** | GPLv2 / Commercial | https://www.mysql.com | Client/server SQL engine accessed via `import { SQL } from "bun"` |
| **OpenAPI 3.1.0 Specification** | Apache-2.0 | https://spec.openapis.org/oas/v3.1.0 | Machine-readable HTTP contract served at `/__astrake/openapi.json` |
| **Web Crypto API (`crypto.subtle`)** | W3C / WHATWG | https://www.w3.org/TR/WebCryptoAPI/ | HMAC SHA-256 signing and verification for JWT tokens and SHA-256 checksums/hashes |
| **RFC 4180 CSV** | IETF Informational | https://datatracker.ietf.org/doc/html/rfc4180 | Zero-dependency CSV serializer in `exportToCsv()` |
| **Conventional Commits** | CC BY 3.0 | https://www.conventionalcommits.org | Commit format consumed by `tools/changelog.ts` |
| **Keep a Changelog** | MIT | https://keepachangelog.com | Format used for `CHANGELOG.md` |

---

## Dependency Verification & Non-Affiliation

- Exact resolved package versions and transitive dependency licenses live in [`packages/core/package.json`](../packages/core/package.json) and [`bun.lock`](../bun.lock).
- `@astrake/server` is an independent open-source project and is **not** affiliated with, endorsed by, or sponsored by Oven, Inc. (Bun), Hono, Zod, Nodemailer, PostgreSQL Global Development Group, Oracle (MySQL), Microsoft (TypeScript), or any third-party AI API provider (`gemini`, `openai`, `anthropic`, `kilo`).
- Use of `@astrake/server` and all underlying third-party software is subject to the **"as-is, no guarantees"** disclaimer in [`LICENSE`](../LICENSE) and [`docs/LEGAL.md`](./LEGAL.md).
