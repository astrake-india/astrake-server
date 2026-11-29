# Claude Code Instructions — `@astrake/server`

## Build, Typecheck & Test Commands

- **Full CI-parity validation:** `bun run validate` (runs typecheck, `bun test --jobs=1`, build, and version sync)
- **Typecheck:** `bun run check` and strict `bun run typecheck`
- **Test suite:** `bun test --jobs=1` (runs all SQLite + PG integration tests when `TEST_PG_URL` is set in `.env`)
- **Build:** `bun run build`

## Architectural Guidelines

- **Slim Framework:** Keep `@astrake/server` focused on typed config (`astrake.config.ts`), schema-first resources (`defineResource`), and mounted `OpenAPIHono` procedural modules (`mountModule`). Do not introduce external ORMs or worker queues.
- **Canonical Naming (`v1.0.0`):** Use `initAstrakeServer`, `defineAstrakeConfig`, `AstrakeHttpError`, `AstrakeDatabase`, `AstrakeConfig`, `AstrakeHonoVariables`, `/__astrake/*` routes, and `astrake-server` CLI exclusively.
- **Three-Client Parity:** Keep SQLite, MySQL, and PostgreSQL working via `import { SQL } from "bun"`. Keep dialect-specific SQL inside `packages/core/src/db.ts`.
- **Types-First & Strict TS:** Update `packages/core/src/types.ts` first for public API changes. Never use `as any` to bypass compiler errors.
- **Consult `AGENTS.md` and `llms-full.txt`** for complete contracts and the Release Gate Rule (`db.ts`, `pg-*.test.ts`, `.github/workflows/*.yml`, `bun-types` changes require a PR with green CI).

## Procedural Endpoints (`v1.0.0`)

- Mount sub-routers via `mountModule(path, router, { protected: true, roles: [...], audit: true, rateLimit: true, openApiTags: [...] })`.
- Use `OpenAPIHono<{ Variables: AstrakeHonoVariables }>()` and `validate({ json, query, params })`. Read validated payloads from `c.var.valid`.
- Return envelopes via `c.var.ok()`, `c.var.list()`, `c.var.created()`, `c.var.noContent()`, and `c.var.fail()`.
- Throw `AstrakeHttpError` for controlled HTTP failures.
- Wrap custom SQL lists in `c.var.db.page(fragment, opts)`.

## Commit & Release Rules

- Use Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `ci:`).
- Never manually run `npm publish`. Bump `VERSION`, run `bun run release:prep`, verify with `bun run validate && bun run typecheck`, and merge via PR to `main` (OIDC Trusted Publishing handles npm).
