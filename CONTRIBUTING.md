# Contributing to `@sendatz/vega`

Use the [security policy](SECURITY.md) to report vulnerabilities privately. For other changes, open a pull request that explains the user-visible behavior and how you verified it.

## Develop and verify a change

Use Node.js 22 or later and Git. In your development checkout, run `npm ci` to install dependencies from the lockfile.

Write down the behavior you intend to change. Add or update a test, run it to confirm the expected failure, and make the smallest change that passes it. Keep tests green while refactoring.

```sh
npm run check
```

The gate runs strict TypeScript checks, the repository self-gate, the build, and the Node.js test suite. Include the test command and result in your pull request. Update both READMEs for changes to shared usage instructions.

## Architecture

The dependency rules in `.dependency-cruiser.cjs` enforce the five layers and reject cycles.

| Layer | Responsibility and import boundary |
| --- | --- |
| 1. `src/types.ts` | Pure domain types. This leaf has no imports from `src/`. |
| 2. `src/core/` | Git scope, configuration, trust, policy resolution, caching, and audit. The layer has no dependencies on runners, adapters, or the CLI. `src/core/doctor.ts` is reserved for the doctor aggregation exception. |
| 3. `src/runners/` | Static checks, tests, specialized verification, and missions. This layer can depend on core and domain types. |
| 4. `src/adapters/` | Agent skills and hooks, orchestrator integrations, and schedule generation. This layer can depend on core and domain types. |
| 5. `src/cli.ts` | CLI entry point. Wires core, runners, and adapters together. |

## Self-gate rules

`scripts/self-gate.mjs` runs dependency-cruiser and checks production TypeScript. It flags explicit `any`, non-null assertions, TypeScript and ESLint suppression directives, `console.*` logging, hardcoded user paths, and legacy brand references. Use strict TypeScript with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. Keep comments for external constraints that the code alone cannot express.

Keep the core vendor-neutral. Put organization-specific behavior in external Policy Packs. Node.js and Git are the core runtime prerequisites. Keep MCP servers, orchestrators, cloud CLIs, and `pstack` optional. Store generated files outside the target repository and retain the trust check for repository-defined commands.

## Contribution terms

Section 5 of the Apache License, Version 2.0 (Apache-2.0), governs contributions intentionally submitted for inclusion in the project. Submit work you have the right to contribute. [License text](LICENSE)
