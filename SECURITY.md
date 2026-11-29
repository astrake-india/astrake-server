# Security Policy — `@astrake/server`

## Supported Versions

Only the current active release series of `@astrake/server` receives security updates.

| Version | Supported |
|---|---|
| `1.0.x` | ✅ Supported (Current) |
| `0.9.x` | ❌ Deprecated (`@astrake/lumora-server` EOL) |
| `< 0.9.0` | ❌ End of Life / Unsupported |

> [!NOTE]
> `@astrake/server` `1.0.0+` includes constant-time token and JWT HMAC signature verification, enforced JWT expiration (`exp`) checks, production guardrails blocking `auth.mode: "disabled"` and destructive migrations, fail-closed SSE/WebSocket auth and `permissions.scope` / `allowRecord` enforcement across CRUD, bulk, and CSV export endpoints, sandboxed upload serving (`Content-Security-Policy: sandbox`), baseline security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `X-Request-Id`), SHA-256 hash-chained audit logs, and Sigstore build provenance via npm OIDC Trusted Publishing.

## Reporting a Vulnerability

**Please do not report security vulnerabilities via public GitHub issues.**

Report vulnerabilities privately by opening a [GitHub Security Advisory](https://github.com/astrake-india/astrake-server/security/advisories/new) or contacting the maintainer via https://github.com/madlybong.

### What to Include

- A clear description of the vulnerability and its potential impact.
- Minimal reproduction steps or a proof-of-concept.
- Any suggested mitigations or patches, if available.

### Response Timeline

- **Acknowledgement:** within 72 hours of a valid report.
- **Status update:** within 14 days.
- **Resolution target:** within 90 days, depending on severity and complexity.

## Disclosure Policy

This project follows **coordinated disclosure**. Public details are published only after a fix has been released or after 90 days have elapsed, whichever comes first.

## No Bounty Program

This is an independent open-source project maintained by a single author; there is no bug bounty program. Responsible reporters are credited in release notes upon request.

## Disclaimer

`@astrake/server` is provided "as is" without warranty of any kind. See [docs/LEGAL.md](./docs/LEGAL.md) for the full warranty disclaimer and legal notice.
