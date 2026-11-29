# Releases — `@astrake/server`

## Single Source of Truth (`VERSION`)

`@astrake/server` uses the root [`VERSION`](../VERSION) file as the single centralized version source. [`tools/version.ts`](../tools/version.ts) synchronizes it to:

- [`package.json`](../package.json) (`astrake-server-workspace`)
- [`packages/core/package.json`](../packages/core/package.json) (`@astrake/server`)
- [`apps/starter/package.json`](../apps/starter/package.json) (`@astrake-server/starter`)

```bash
# Sync versions from VERSION
bun run version:sync

# Verify workspace manifests match VERSION with no dirty diff
bun run version:check
```

---

## Automated Release Flow (`release.yml`)

Releases are automated by [`.github/workflows/release.yml`](../.github/workflows/release.yml) using **npm OIDC Trusted Publishing** and Sigstore build provenance (`--provenance`).

### Standard Release Workflow

1. Ensure `main` is clean and all feature PRs are green and merged.
2. Update [`VERSION`](../VERSION) (e.g., `1.0.0` → `1.0.1`).
3. Run `bun run release:prep` to sync package versions and update `CHANGELOG.md`.
4. Review `CHANGELOG.md` and run full verification:
   ```bash
   bun run validate && bun run typecheck
   ```
5. Commit with Conventional Commits on a release branch (or PR to `main`):
   ```bash
   git commit -am "chore(release): bump version to X.Y.Z"
   ```
6. Merge via PR to `main` (or push a `v*` tag).

When `VERSION` changes on `main` (or a `v*` tag is pushed), `release.yml` automatically:

1. Checks out full git history and installs dependencies (`bun install --frozen-lockfile`).
2. Sets up Bun `1.3.14` and Node `24` with `npm@latest` for OIDC Trusted Publishing.
3. Verifies `version:sync` produces no unexpected diff.
4. Runs `bun run build` and `bun run test` (against the PostgreSQL 16 service container).
5. Runs `bun run changelog` and commits any `CHANGELOG.md` update.
6. Tags `vX.Y.Z` and creates a GitHub Release with `packages/core/*.tgz` and release notes extracted from `CHANGELOG.md`.
7. Publishes `@astrake/server` to `https://registry.npmjs.org/` with `npm publish --provenance --access public` (falling back to `npm stage publish --provenance --access public` when required by OIDC scope), executing `packages/core/package.json`'s `prepack`/`postpack` scripts to bundle `LICENSE`, `README.md`, `CREDITS.md` (copied from `docs/CREDITS.md`), `CHANGELOG.md`, `llms.txt`, `llms-full.txt`, and `AGENTS.md` alongside `dist/` into the npm tarball.

> [!IMPORTANT]
> Never run `npm publish` manually or create manual GitHub Releases. Authentication uses GitHub Actions OIDC (`id-token: write`) configured for `astrake-india/astrake-server` (`release.yml`) on npmjs.com — no `NPM_TOKEN` secret is used.

---

## npm Registry Metadata

| Setting | Value |
|---|---|
| Registry | `https://registry.npmjs.org/` |
| Package | `@astrake/server` |
| Scope | `@astrake` |
| Access | `public` |
| Provenance | `true` (OIDC Trusted Publishing) |
| Repository | `https://github.com/astrake-india/astrake-server` |
| Homepage | `https://github.com/astrake-india/astrake-server#readme` |
| CLI Binary | `astrake-server` |

---

## Changelog Generation (`tools/changelog.ts`)

`bun run changelog` inspects `git log` since the latest git tag using [Conventional Commits](https://www.conventionalcommits.org/):

| Commit Prefix | Changelog Section |
|---|---|
| `BREAKING CHANGE` | ⚠ Breaking Changes |
| `feat:` | Added |
| `fix:` | Fixed |
| `perf:`, `refactor:` | Changed |
| `docs:` | Documentation |
| `chore:`, `ci:`, `build:`, `test:`, `style:` | Maintenance |
