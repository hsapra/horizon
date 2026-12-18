# Contributing to Horizon

Thank you for contributing to **Horizon**! Horizon is licensed under **Apache 2.0** and built in the open.

## Quickstart

```bash
make doctor     # Check for Node with built-in SQLite, npm and Git
npm ci          # Install the lockfile
make build      # Build the control plane, CLI, desktop and Workbench
make check      # Run static lints, typechecks, unit tests & production build
```

For a working server follow the [local walkthrough](README.md). The Vite dev server alone does not run the scheduler. The [validation record](docs/reports/V2-VALIDATION.md) separates deterministic checks from opt-in subscription experiments. Keep CI free of paid calls.

## Architectural & Code Standards

Please read [`AGENTS.md`](./AGENTS.md) before making changes — it defines package dependency rules, security/privilege invariants, and UI design tokens.

### Before Opening a Pull Request
1. Keep PRs focused on a single feature, bugfix, or documentation improvement.
2. Add or update Vitest tests in `packages/core` when modifying schemas, policy rules, event bus routing, or state transitions.
3. Run `make check` locally and confirm zero lint errors, zero type errors, and passing tests.
4. Use clear, conventional commit prefixes (`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`).
