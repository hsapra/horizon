# Security Policy

## Operating boundaries

- Treat the data directory, its backups, sign-in links, bearer tokens and host
  login as secrets. Use one dedicated host account. Vault encryption does not
  protect credentials against an attacker with the adjacent vault key.
- Complete first setup privately on loopback. Use TLS and a strict origin
  allowlist for team access. Avoid logging query
  strings, which can carry session credentials. See [deployment](docs/DEPLOYMENT.md).
- Measured goals use the host's Claude subscription. The provider sees objectives,
  feedback, prior findings, retrieved lessons and results of approved reads. Repository reads use
  the creator's personal credential. Live grants cover the selected repository's runs, issues and pull requests. The CLI has no
  ambient tools. Only simulated environments register measured write tools.
  Treat the local journal as sensitive. It includes complete model requests,
  tool arguments and results. A missing bill requires [operator reconciliation](docs/DEPLOYMENT.md#reconcile-a-missing-inference-charge).
  Never delete the database to retry an uncertain action.
- Review lesson text for private information. Sharing exposes that version to
  other authorized owners' goals on the same approved source, including older
  approvals. Withdrawal cannot recall data already sent to a provider.
- Goal models have no native shell. [Local report automation](docs/DEPLOYMENT.md#optional-local-report-automation)
  is off by default. Docker access grants substantial host authority. Use only
  a trusted image on a dedicated host. Keep general [sandbox providers](docs/SANDBOX_PLUGINS.md)
  and credentials isolated.
  Only the original administrator may import the host's GitHub CLI credential.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities (especially sandbox escapes, credential leaks, JWT bypasses, or cross-user context leaks).

Instead, report vulnerabilities privately to the repository maintainers via GitHub Security Advisories (**Security → Advisories → Report a vulnerability**). Include:
1. Affected package and version/commit
2. Steps to reproduce or minimal proof-of-concept
3. Potential impact

We aim to acknowledge reports within 48 hours and provide a fix or mitigation plan promptly.
