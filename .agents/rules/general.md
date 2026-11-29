# `@astrake/server` — Monorepo General Development Rules

This catalog defines repository-wide development, testing, and release rules.

## General Repository Hard Rules

| ID | Rule | Requirement |
|---|---|---|
| G1 | **Conventional Commits Only** | Commits MUST use standard Conventional Commit syntax (`feat:`, `fix:`, `perf:`, `refactor:`, `docs:`, `chore:`, `ci:`, `build:`, `test:`). `tools/changelog.ts` depends on this format. |
| G2 | **Full CI-Parity Verification** | Run `bun run validate` (executes `check`, `bun test --jobs=1`, `build`, and `version:sync`) and `bun run typecheck` before opening a PR or marking work complete. |
| G3 | **Automated OIDC Releases** | Never run `npm publish` or create GitHub Releases manually. Update `VERSION`, run `bun run release:prep`, commit `chore(release): bump version to X.Y.Z`, and merge via PR to `main` so `.github/workflows/release.yml` publishes via npm OIDC Trusted Publishing. |
| G4 | **Branch-First Release Gate** | Any commit touching `packages/core/src/db.ts`, `packages/core/test/pg-*.test.ts`, `.github/workflows/*.yml`, or `bun-types` boundaries MUST go through a branch + Pull Request with green CI before merging to `main`. Never push these directly to `main`. |
| G5 | **Full Local Suite Before Push** | Run `bun test --jobs=1` locally before pushing. With `TEST_PG_URL` configured in `.env`, all tests across all 38+ files (including 4 `pg-*.test.ts` files / 6 PG tests) must pass. Never push with unexpected test failures. |
| G6 | **GitHub-Only Documentation Parity** | Keep all documentation strictly inside this GitHub repository (no external website links), keep upstream open-source credits accurate in `docs/CREDITS.md`, make zero guarantee/marketing claims, and update `llms-full.txt` alongside any public API change. |
