# `@astrake/server` — Agentic Skills Playbook

Reusable operational workflows for agents working in this repository.

## Skill 1 — `add-bun-native-api`
**Trigger:** Writing or modifying code that calls `new SQL(...)`, `Bun.serve(...)`, `Bun.cron(...)`, `Bun.CryptoHasher`, or any `bun:*` API.
**Steps:**
1. Open `node_modules/bun-types/` and read the exact `.d.ts` declaration for the API.
2. Check for `@deprecated` annotations and `readonly` constraints.
3. Implement using only verified signatures; never use `as any`.
4. Run `bun run check` and `bun run typecheck`.

## Skill 2 — `add-postgresql-feature`
**Trigger:** Modifying `packages/core/src/db.ts` or PostgreSQL behavior.
**Steps:**
1. Read `node_modules/bun-types/` SQL option declarations first.
2. Preserve three-client parity (`sqlite`, `mysql`, `postgresql`) inside `db.ts` (Rule D2).
3. Run `bun run check`, `bun run typecheck`, and `bun run build`.
4. Create a feature/fix branch (`feat/...` or `fix/...`); never push `db.ts` changes directly to `main` (Rule G4).
5. Run `bun test --jobs=1`:
   - With `TEST_PG_URL` configured in `.env`, all tests across all test files must pass.
   - Without local PostgreSQL, all non-PG tests must pass and only the 4 `pg-*.test.ts` files (6 tests) may fail with connection refused.
6. Open a PR, wait for green GitHub Actions CI (`ci.yml` with Postgres 16 container), then merge.

## Skill 3 — `release-safely`
**Trigger:** Preparing a new versioned release after all feature PRs are merged to `main`.
**Prerequisites:** Clean `main` branch, green CI on `main`.
**Steps:**
1. `git checkout main && git pull origin main`
2. Update `VERSION`.
3. Run `bun run release:prep` (`version:sync` + `changelog`).
4. Review generated `CHANGELOG.md`.
5. Run `bun run validate && bun run typecheck`.
6. Verify clean version sync via `bun run version:check` (or stage changes and commit `chore(release): bump version to X.Y.Z`).
7. Push via PR to `main`; `.github/workflows/release.yml` automatically tags `vX.Y.Z`, creates the GitHub Release, and publishes `@astrake/server` to npm via OIDC Trusted Publishing (`--provenance`). Never run `npm publish` manually.

## Skill 4 — `write-pg-integration-test`
**Trigger:** Adding or editing `packages/core/test/pg-*.test.ts`.
**Rules:**
1. Import `packages/core/test/pg.config.ts` (reads `TEST_PG_URL`); never hardcode credentials.
2. Scope test DDL to the `astrake_test_schema` schema and clean up tables/connections in `afterAll` / `afterEach`.
3. Verify via a PR against the CI PostgreSQL 16 service container.

## Skill 5 — `debug-ci-failure`
**Trigger:** GitHub Actions failure on a PR or `main` push.
**Steps:**
1. Inspect the failing step log (`check`, `typecheck`, `test`, `build`, or `version:sync`).
2. Reproduce locally with `bun run validate && bun run typecheck`.
3. Fix on a branch and verify locally before pushing.
