# Rule set templates

The personal, organization, and product examples below are complete `svega-pack.json` rule files. Adapt the IDs, commands, and paths to the repositories that use the rule set. Ship every referenced script, config, spec, and model alongside the rule file.

## Personal review settings

Save under `~/.config/svega/packs/personal-review/` or the equivalent XDG config directory.

```json
{
  "version": 1,
  "id": "personal-review",
  "name": "Personal review settings",
  "scope": "personal",
  "reviewCriteria": [
    {
      "id": "focused-test-evidence",
      "title": "Include focused test evidence",
      "description": "Record the command and result of the check that exercises the changed behavior.",
      "severity": "advisory",
      "enforce": "default"
    }
  ]
}
```

## Organization safety rules

The default `matchMode: "auto"` matches `ops/production` and all files beneath it, including `ops/production/eu/config.json`. Test the directory, a nested file, and an allowed path such as `ops/staging/config.json` with `svega pack test-restriction`. A project rule set or repository config cannot override or disable rules marked `"enforce": "locked"`.

```json
{
  "version": 1,
  "minVegaVersion": "0.2.0",
  "id": "org-safety",
  "name": "Organization safety rules",
  "scope": "org",
  "guard": {
    "requirePassingReview": {
      "enabled": true,
      "enforce": "locked",
      "branches": ["main", "release/*"]
    },
    "protectedPaths": [
      {
        "id": "production-config",
        "pattern": "ops/production",
        "reason": "Production configuration changes require release-owner review.",
        "suggestedCommand": "git status --short",
        "enforce": "locked"
      }
    ],
    "blockedCommands": [
      {
        "id": "direct-production-deploy",
        "match": "npm run deploy:production",
        "reason": "Run production deploys through the approved release workflow.",
        "suggestedCommand": "git diff --stat",
        "enforce": "locked"
      }
    ]
  },
  "reviewCriteria": [
    {
      "id": "authorize-sensitive-operations",
      "title": "Check authorization on sensitive operations",
      "description": "Show where the server checks authorization for each new sensitive operation.",
      "severity": "blocking",
      "enforce": "locked"
    }
  ]
}
```

## Product rule set (`search-app`)

Make the parent rule set in `extends` (`org-safety`) available to consumers. This example assumes the target `example/search-app` repository supplies the npm scripts and tools below, and that the rule set ships its own `checks/`, `tests/`, `ui/`, `api/`, and `formal/` assets. Run `svega pack show-active` from a matching repository to confirm the resolved rules.

```json
{
  "version": 1,
  "minVegaVersion": "0.2.0",
  "id": "search-app",
  "name": "Search app rules",
  "scope": "product",
  "extends": ["org-safety"],
  "match": {
    "repos": ["example/search-app"]
  },
  "filePatternChecks": [
    {
      "id": "no-debugger-statement",
      "pattern": "debugger;",
      "files": "src/**/*.js",
      "reason": "Remove the debugger statement before merging.",
      "suggestedFix": "Delete the debugger; line.",
      "severity": "error",
      "ratchetMode": "diff-lines",
      "enforce": "default"
    }
  ],
  "checks": [
    {
      "id": "lint",
      "command": "npm exec --no -- eslint --format json .",
      "parser": "eslint-json",
      "ratchetMode": "diff-lines"
    },
    {
      "id": "types",
      "command": "npm exec --no -- tsc --noEmit --pretty false",
      "parser": "tsc",
      "ratchetMode": "baseline-fingerprint"
    },
    {
      "id": "search-migrations",
      "command": "node \"${packDir}/checks/migration-layout.mjs\"",
      "parser": "vega-json",
      "ratchetMode": "diff-files"
    }
  ],
  "tests": {
    "unit": { "command": "node --test test/search.test.js" },
    "integration": {
      "command": "node --env-file=.env.test \"${packDir}/tests/integration.mjs\"",
      "isolatedCommand": "node --env-file=.env.test \"${packDir}/tests/integration.mjs\" --isolated",
      "scrubEnv": ["DATABASE_URL", "API_TOKEN"],
      "requireEnvFile": { "path": ".env.test", "equals": { "APP_ENV": "test" } },
      "readOnlyWorktree": true
    }
  },
  "verify": {
    "config": "ui/playwright.config.mjs",
    "command": "npm exec --no -- playwright test --config \"$SVEGA_VERIFY_CONFIG\" --output \"$SVEGA_ARTIFACT_DIR\" --reporter=json",
    "env": { "CI": "true" },
    "drivers": [
      {
        "id": "web-search",
        "kind": "web",
        "start": "npm run dev",
        "diagnose": "node \"${packDir}/verify/diagnose-web.mjs\"",
        "exercise": "node \"${packDir}/verify/exercise-search.mjs\"",
        "evidenceGlob": ["artifacts/search/**/*.png", "artifacts/search/**/*.json"],
        "teardown": "node \"${packDir}/verify/teardown-web.mjs\"",
        "timeoutMs": 60000,
        "envTemplate": { "APP_ENV": "test" }
      }
    ],
    "featureMap": [
      {
        "id": "search-empty-state",
        "coveredFiles": ["src/search", "src/pages/search.tsx"],
        "driverId": "web-search",
        "scenario": "Render the empty state for an unmatched query",
        "required": true
      }
    ],
    "targets": [
      {
        "kind": "web",
        "startCommand": "npm run dev",
        "checkInstructions": "Open /search, enter an unmatched query, and confirm the empty-state message renders."
      },
      {
        "kind": "api",
        "startCommand": "npm start",
        "checkInstructions": "GET /search?q=nonexistent returns HTTP 200 with an empty items array."
      }
    ]
  },
  "contract": {
    "openApiSpec": "api/openapi.json",
    "routeExtractor": "node \"${packDir}/api/routes.mjs\""
  },
  "formalDir": "formal",
  "reviewCriteria": [
    {
      "id": "search-response-compatibility",
      "title": "Preserve the search API response shape",
      "description": "Confirm existing search clients still accept the changed response shape.",
      "severity": "blocking",
      "enforce": "default"
    }
  ]
}
```

### Which findings block the change (`ratchetMode`)

| Value | Meaning |
| --- | --- |
| `diff-lines` | Findings on changed lines block the change. |
| `diff-files` | Findings anywhere inside changed files block the change, including pre-existing problems in touched files. |
| `baseline-fingerprint` | Findings beyond the saved baseline counts block the change. Default for custom checks. |

Use `baseline-fingerprint` for locationless `exit-code` checks, because both diff filters drop `file: "."`. Run `svega baseline record` on a clean checkout of the base revision before introducing changes; running it after a change records the new failures as existing findings.

### Custom checks and parsers

`${packDir}` expands to the directory of the rule set that defines the command. Checks run from the target worktree by default. Set `cwd` to a directory inside that worktree when a tool needs a different working directory. Emit absolute or repository-relative file paths so the finding filter can match the Git diff.

A custom check does not count as exercising evidence by default, even when it exits zero. Checks with the `jest`, `vitest`, `node-test`, or `generic-test` tool count from their tool identity unless they declare `"evidence": "static"`. For a behavioral check with the default `custom` tool, declare `"evidence": "exercise"`. Omit `evidence` or use `"evidence": "static"` for syntax, type, lint, and other static checks. Known static tool identities remain non-exercising even when a check ID or exit code passes, and Vega rejects `"evidence": "exercise"` on those tools. Vega cannot verify that a declared exercise command really exercises behavior. The declaration is part of the trusted command configuration, so approve that source only after reviewing both the command and the declaration.

Resolve bundled dependencies from the rule set directory. For target-repository dependencies, use `createRequire(join(targetPackageDir, 'package.json'))` from `node:module` and `node:path`. Some ESM-only packages require dynamic `import()`.

Supported parsers: `sarif` (SARIF 2.1.0), `eslint-json` (ESLint JSON), `depcruise-json` (dependency-cruiser JSON), `tsc` (TypeScript diagnostics), `vega-json`, and `exit-code` (nonzero exit produces a single locationless finding). With `vega-json`, print a findings array or an object with a `findings` array:

```json
{
  "findings": [
    {
      "ruleId": "search-migration-name",
      "file": "db/migrations/add_search_index.sql",
      "line": 1,
      "severity": "error",
      "message": "Prefix the migration filename with its version."
    }
  ]
}
```

When a check tool crashes, write the error to stderr, exit nonzero, and emit no valid `vega-json` object so Vega reports `status: "error"`. Test each custom check with a passing case, a known failure, and a missing-dependency error.

## Advanced configuration

### Tests, environment isolation, and UI targets

Run `svega test --mode <name> [--isolated]`. `--isolated` selects `isolatedCommand`, and the script provides the isolation. `requireEnvFile` verifies the listed values inside the worktree env file before launch; the test command loads the file itself (`--env-file`). `scrubEnv` removes listed keys from the inherited environment before `tests.<name>.env` is applied. On macOS, `readOnlyWorktree` denies writes inside the target worktree for host commands.

`verify.targets` documents what an independent reviewer should exercise (`startCommand` and `checkInstructions`). Vega prints target instructions for reviewers and does not auto-execute target strings. `svega test-ui` runs the actual Playwright config (`verify.config`) or custom command (`verify.command`) with `SVEGA_VERIFY_CONFIG`, `SVEGA_ARTIFACT_DIR`, `SVEGA_REPORT_PATH`, and `SVEGA_SPEC_FILTER`.

`verify.drivers` declares executable runtime-verification drivers. A driver requires `id`, `kind` (`cli`, `web`, `api`, `mobile`, or `custom`), and `exercise`; optional `start`, `diagnose`, `teardown`, `timeoutMs`, `envTemplate`, and repository-relative `evidenceGlob` values describe the full lifecycle. `${packDir}` expands in the command fields. Vega validates and resolves driver declarations but does not execute them yet.

`verify.featureMap` maps target-repository files to a declared driver. `coveredFiles` entries are repository-relative files or directories; a directory matches only at a path-component boundary, so `src/search` matches `src/search/query.ts` but not `src/searching.ts`. Every `driverId` must resolve to a driver in the final layered policy. Drivers and feature entries merge by `id` across layers, with the higher layer replacing the same `id`.

### API contracts and backend route extractors

`contract.openApiSpec` resolves relative to the declaring rule set directory. Validate assets with `svega pack validate <dir-or-archive>`. Run `svega check-api --api-cwd <dir>` to scan backend source. When `contract.routeExtractor` is configured, it runs in the API directory and prints a JSON array such as `[{"method":"GET","path":"/search"}]`. Executable commands require command approval (see `SECURITY.md`).

### Quint model drift and required checks

For authoring guidance, non-circular anchor updates, and reviewer checks, read `references/model-checks.md`.

Configure external pack models with `formalDir`, nonstandard repository roots with `repositoryModelDirs`, and mandatory enforcement with `requiredModelChecks` in `svega-pack.json`:

```json
{
  "formalDir": "formal",
  "repositoryModelDirs": ["specs/quint"],
  "requiredModelChecks": [{ "source": "pack", "id": "retry-once" }]
}
```

Save `formal/manifest.json` next to `retry.qnt` with `witnessTest`, `coveredFiles`, and `syncedCommitSha` pointing to the reviewed target implementation commit:

```json
{
  "specs": [
    {
      "id": "retry-once",
      "file": "retry.qnt",
      "main": "Retry",
      "invariant": "atMostOnce",
      "witnessTest": "retryAfterDeliveryTest",
      "bounds": "4",
      "coveredFiles": ["src/jobs/deliver.ts", "src/jobs/retry.ts"],
      "syncedCommitSha": "0123456789abcdef0123456789abcdef01234567"
    }
  ]
}
```

Run `svega check-model --spec retry-once --verify-mutants`. When both drift fields are set, Vega compares `coveredFiles` against `syncedCommitSha` including staged, unstaged, and untracked changes.

### Distribution sources and custom resolvers

| Storage | Example source |
| --- | --- |
| Repository directory | `.svega/packs/search-app` |
| Local config directory | `"${XDG_CONFIG_HOME:-$HOME/.config}/svega/packs/personal-review"` |
| Public or private Git | `'git+https://git.example.org/example/vega-rules.git#ref=v1.0.0&path=packs/search-app'` |
| npm | `npm:@example/search-app-rules@1.0.0` |
| HTTPS | `https://packages.example.org/rules/org-safety-v1.0.0.tgz` |
| S3 | `s3://example-rules/packs/org-safety-v1.0.0.tgz` |
| GCS | `gs://example-rules/packs/org-safety-v1.0.0.tgz` |
| Custom resolver | `rules:search-app/v1.0.0` with `rules` configured in `packResolvers` |

Archive a rule set with `svega pack bundle <dir> --out <file.tgz>` outside the source directory. Publish the archive and its `.sha256` sidecar, then register the versioned URI with `svega pack register <source> --sha256 <hash>`. S3 and GCS sources require their cloud CLI and credentials. For private HTTPS headers, reference environment variables with `env:VARIABLE_NAME` instead of hardcoding secrets. Configure custom resolvers with `svega config add-resolver <scheme> --command <cmd...>` and keep credentials in the environment or platform credential store.
