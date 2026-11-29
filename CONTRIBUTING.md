# Contributing

```bash
bun install
bun run test        # unit + git integration tests
bun run typecheck
bun run format      # prettier
bun run ui          # local dashboard at http://localhost:4321
```

- Branch from `main` and keep each pull request to one change.
- Add or update tests with any behavior change. Code in `src/fix/` is tested against real temporary git repositories; follow that pattern.
- Note user-facing changes in `CHANGELOG.md`.
- Call out anything that touches tokens, pushes, or what the agents are allowed to read or write.
