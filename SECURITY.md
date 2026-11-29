# Security Policy — `@astrake/server`

## Supported Versions

Only the current active release series of `@astrake/server` receives updates.

| Version | Supported |
|---|---|
| `1.0.x` | ✅ Supported (Current) |
| `0.9.x` | ❌ Deprecated (`@astrake/lumora-server` EOL) |
| `< 0.9.0` | ❌ End of Life / Unsupported |

> [!NOTE]
> `@astrake/server` includes optional helpers such as constant-time token/HMAC comparisons, JWT expiration (`exp`) checks, production config validation rejecting `auth.mode: "disabled"`, resource `permissions` hooks/scopes, upload sandbox headers, SHA-256 audit row chaining, and Sigstore build provenance (`--provenance`) on npm releases. **These helpers do not constitute a guarantee of security or compliance — see [docs/LEGAL.md](./docs/LEGAL.md).**

## Reporting a Vulnerability

**Please do not report security vulnerabilities via public GitHub issues.**

Report vulnerabilities privately by opening a [GitHub Security Advisory](https://github.com/astrake-india/astrake-server/security/advisories/new) or contacting the maintainer via https://github.com/madlybong.

### What to Include

- A clear description of the issue and its potential impact.
- Minimal reproduction steps or a proof-of-concept.
- Any suggested mitigations or patches, if available.

### Response Target

- **Acknowledgement:** within 72 hours of a valid report (best effort).
- **Status update:** within 14 days (best effort).
- **Resolution target:** within 90 days depending on severity and maintainer availability (best effort, no SLA guarantee).

## Disclosure Policy

This project aims to follow **coordinated disclosure**. Public details are published only after a fix has been released or after 90 days have elapsed, whichever comes first.

## No Bounty Program

This is an independent open-source project maintained by a single author; there is no bug bounty program. Responsible reporters are credited in release notes upon request.

## No Guarantees Disclaimer

`@astrake/server` strictly does not guarantee any feature or security property and is provided **"as is"** without warranty of any kind. See [LICENSE](./LICENSE) and [docs/LEGAL.md](./docs/LEGAL.md).
