# Contributing to Horizon

Thank you for contributing to **Horizon**! Horizon is licensed under **Apache 2.0** and built in the open.

## Quickstart

```bash
make doctor     # Verify Node 22+, npm, git
make setup      # Install dependencies across workspaces
make dev        # Launch Horizon Workbench at http://localhost:5173
make check      # Run static lints, typechecks, unit tests & production build
```

## Architectural & Code Standards

Please read [`AGENTS.md`](./AGENTS.md) before making changes — it defines package dependency rules, security/privilege invariants, and UI design tokens.

### Before Opening a Pull Request
1. Keep PRs focused on a single feature, bugfix, or documentation improvement.
2. Add or update Vitest tests in `packages/core` when modifying schemas, policy rules, event bus routing, or state transitions.
3. Run `make check` locally and confirm zero lint errors, zero type errors, and passing tests.
4. Use clear, conventional commit prefixes (`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`).
