# Security Policy

## Operating boundaries

- Treat the data directory, its backups, sign-in links, bearer tokens and host
  login as secrets. Use one dedicated host account. Vault encryption does not
  protect credentials against an attacker with the adjacent vault key.
- Complete first setup privately on loopback. Use TLS and a strict origin
  allowlist for team access. Verify webhook signatures and avoid logging query
  strings, which can carry session credentials. See [deployment](docs/DEPLOYMENT.md).
- Measured goals use the host's Claude subscription. The provider sees objectives,
  feedback, prior findings and scoped session or workflow metadata. Repository
  reads require the creator's personal GitHub credential. The gateway offers no writes or model tools.
  Usage is an estimate. A missing receipt holds the reservation. Never delete
  the database to retry an uncertain action.
- Existing general crews have broader capabilities. Review connector scopes,
  [sandbox isolation](docs/SANDBOX_PLUGINS.md) and human approval policies
  before enabling them. Legacy providers have different metering and isolation
  behavior. Keep untrusted code away from host credentials and network access.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities (especially sandbox escapes, credential leaks, JWT bypasses, or cross-user context leaks).

Instead, report vulnerabilities privately to the repository maintainers via GitHub Security Advisories (**Security → Advisories → Report a vulnerability**). Include:
1. Affected package and version/commit
2. Steps to reproduce or minimal proof-of-concept
3. Potential impact

We aim to acknowledge reports within 48 hours and provide a fix or mitigation plan promptly.
