# Contributing to Sentiri SeatCheck

Thank you for your interest in contributing to **Sentiri SeatCheck**!

## Philosophy

- **Zero runtime dependencies.** Keep `dependencies` empty so the probe stays lightweight, auditable, and runnable anywhere Node &ge; 20 is installed.
- **Fast & concrete diagnostics.** Every probe should test a real, reproducible agent-loop failure mode and emit an actionable recommendation when it warns or fails.
- **Node native TypeScript.** Use erasable TypeScript syntax (`erasableSyntaxOnly: true`) so Node 22.6+ can run source and tests directly without a build step, while `npm run build` compiles cleanly for Node &ge; 20.

## Local Development

```bash
node --test test/*.test.ts
```

With TypeScript installed (`npm install`):

```bash
npm run typecheck
npm run build
npm test
```

## Pull Requests

1. Add or update mock-server tests in `test/seatcheck.test.ts` for any new probe or parser rule.
2. Document new probes or thresholds in `docs/PROBES-REFERENCE.md`.
3. Keep output clean and machine-readable (`--json`).
