# Development Workflow — `@astrake/server`

## Prerequisites & Local Setup

- **Bun:** `1.3.14`
- **TypeScript:** `^5.9.3` (workspace dependency)

```bash
bun install
bun run validate
```

### Local PostgreSQL Setup (Optional)

`bun test --jobs=1` runs the full suite across all test files. The 4 PostgreSQL integration test files (`pg-connection.test.ts`, `pg-crud.test.ts`, `pg-migrations.test.ts`, `pg-realtime.test.ts`, totaling 6 tests) read `TEST_PG_URL` from `.env` (defaulting to `postgres://astrake_test:astrake_test@localhost:5432/astrake_test` in [`packages/core/test/pg.config.ts`](../packages/core/test/pg.config.ts)):

1. Install PostgreSQL 16+ locally.
2. Run the bootstrap SQL script as the `postgres` superuser:
   ```bash
   psql -U postgres -f tools/setup-pg-local.sql
   ```
3. Copy the environment template:
   ```bash
   cp .env.example .env
   ```
4. Run the full suite:
   ```bash
   bun test --jobs=1
   ```
   With local PostgreSQL running, all tests across all test files pass.

---

## Workspace Scripts (`package.json`)

| Script | Command | Purpose |
|---|---|---|
| `bun run dev` | `bun run ./apps/starter/src/index.ts` | Start the reference starter app |
| `bun run check` | `bun run ./tools/check.ts` | Typecheck `packages/core` and `apps/starter` |
| `bun run typecheck` | `bun run --filter '*' typecheck` | Strict typecheck (`noUncheckedIndexedAccess` on core) |
| `bun test --jobs=1` / `bun run test` | `bun test --jobs=1` | Run the sequential test suite |
| `bun run build` | `bun run ./tools/build.ts` | Emit `.d.ts` declarations and Bun bundles for core & starter |
| `bun run validate` | `bun run ./tools/validate.ts` | Full CI-parity pipeline (`check` → `test --jobs=1` → `build` → `version:sync`) |
| `bun run astrake-server` / `bun run cli` | `bun run ./packages/core/bin/init.ts` | Run the local CLI (`init`, `migrate`, `sfe-prep`) |
| `bun run version:sync` | `bun run ./tools/version.ts` | Sync `VERSION` into all workspace `package.json` files |
| `bun run version:check` | `bun run ./tools/version.ts && git diff --exit-code` | Verify manifests match `VERSION` |
| `bun run changelog` | `bun run ./tools/changelog.ts` | Generate changelog section for current `VERSION` |
| `bun run release:prep` | `version:sync && changelog` | Sync versions and update `CHANGELOG.md` |

---

## Coding & Contribution Rules

1. **Types First:** Update [`packages/core/src/types.ts`](../packages/core/src/types.ts) before changing public runtime/config surfaces.
2. **Keep It Slim:** Avoid external ORMs, DI frameworks, or external job queues. Keep DB dialect logic inside [`packages/core/src/db.ts`](../packages/core/src/db.ts).
3. **Read `bun-types` First:** Check `node_modules/bun-types/*.d.ts` before using any `bun:*` API.
4. **Release Gate Rule (Branch + PR Required):** Changes touching `packages/core/src/db.ts`, `packages/core/test/pg-*.test.ts`, `.github/workflows/*.yml`, or `bun-types` boundaries MUST go through a feature branch and Pull Request with green CI before merging to `main`.
5. **Starter App & Docs Parity:** Update `apps/starter` and documentation (`README.md`, `llms.txt`, `llms-full.txt`, `AGENTS.md`, `docs/*`) in the same PR when public contracts change. Keep all links strictly within this GitHub repository (no external documentation sites).
6. **Pre-Commit Verification:** Always run `bun run validate && bun run typecheck` before pushing.
