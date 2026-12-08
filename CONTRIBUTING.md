# Contributing to `@sendatz/vega`

Use the [security policy](SECURITY.md) to report vulnerabilities privately. For other changes, open a pull request that explains the user-visible behavior and how you verified it.

## Develop and verify a change

Use Node.js 22 or later and Git. In your development checkout, run `npm ci` to install dependencies from the lockfile.

Write down the behavior you intend to change. Add or update a test, run it to confirm the expected failure, and make the smallest change that passes it. Keep tests passing while refactoring.

```sh
npm run check
```

This command runs strict TypeScript type-checking (`tsc --noEmit`), architecture and AST checks (`scripts/self-gate.mjs`), the TypeScript build (`tsc`), and the Node.js test suite (`node --test`). Include the test command and result in your pull request. Update both `README.md` and `README.ja.md` when shared usage instructions change.

## Architecture

The dependency rules in `.dependency-cruiser.cjs` enforce five layers and reject cycles.

| Layer | Responsibility and import boundary |
| --- | --- |
| 1. `src/types.ts` | Pure domain types. This leaf has no imports from `src/`. |
| 2. `src/core/` | Git scope, configuration, command approval, rule resolution, caching, and audit logic. May not import from runners, adapters, or the CLI (`src/core/doctor.ts` is the single aggregation exception). |
| 3. `src/runners/` | Static checks, tests, API and model verification, and automated job runs. May depend on `src/core/` and `src/types.ts`. |
| 4. `src/adapters/` | Coding-tool skills and hooks, worktree manager integrations, and schedule generation. May depend on `src/core/` and `src/types.ts`. |
| 5. `src/cli.ts` | CLI entry point wiring core, runners, and adapters together. |

## Code checks

`npm run lint:self` (`scripts/self-gate.mjs`) runs `dependency-cruiser` and checks production TypeScript files. It rejects explicit `any`, non-null assertions (`!`), TypeScript and ESLint suppression comments, `console.*` calls, hardcoded `/Users/<name>/` paths, and legacy brand references. Keep strict TypeScript enabled with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. Add comments only when explaining a non-obvious external constraint.

Keep the core vendor-neutral. Put organization-specific rules in external rule sets (`svega-pack.json`). Node.js and Git are the only core runtime prerequisites; keep MCP servers, worktree managers, cloud CLIs, and `pstack` optional. Keep Vega's own files outside target worktrees and preserve command approval checks for repository-defined commands.

## Contribution terms

Section 5 of the Apache License, Version 2.0 (Apache-2.0), governs contributions intentionally submitted for inclusion in the project. Submit work you have the right to contribute. [License text](LICENSE)
