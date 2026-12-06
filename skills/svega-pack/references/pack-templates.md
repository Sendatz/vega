# Policy Pack templates

The solo, organization, and product examples are complete `svega-pack.json` manifests. Adapt the identifiers, commands, and paths to the repositories that will use the pack.

## Solo pack

Save under `~/.config/svega/packs/solo/` or the equivalent XDG config directory.

```json
{
  "version": 1,
  "id": "solo",
  "name": "Solo engineering preferences",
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

## Organization pack

The default `matchMode: "auto"` matches the plain path `ops/production` and all files below it, including `ops/production/eu/config.json`. Test the directory itself, a nested path, and an allowed path such as `ops/staging/config.json`. A project pack or repository overlay cannot override or disable the locked rule.

```json
{
  "version": 1,
  "id": "org-security",
  "name": "Organization security baseline",
  "scope": "org",
  "guard": {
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
        "id": "direct-live-release",
        "match": "deploy --live",
        "reason": "Run production releases through the approved release workflow.",
        "suggestedCommand": "git diff --stat",
        "enforce": "locked"
      }
    ]
  },
  "reviewCriteria": [
    {
      "id": "authorize-sensitive-operations",
      "title": "Authorize sensitive operations",
      "description": "Show where the server checks authorization for each new sensitive operation.",
      "severity": "blocking",
      "enforce": "locked"
    }
  ]
}
```

## Product pack

Make the parent pack in `extends` available to consumers. This example assumes the target repository supplies the npm scripts and check tools used below. Ship the referenced scripts, configuration, spec, and models with the pack. Run `svega pack explain` from a matching repository to confirm the merged capabilities.

```json
{
  "version": 1,
  "id": "catalog-product",
  "name": "Catalog product policy",
  "scope": "product",
  "extends": ["org-security"],
  "match": {
    "repos": ["catalog-api", "catalog-web"]
  },
  "checks": [
    {
      "id": "source-analysis",
      "command": "node \"${packDir}/checks/analyze.mjs\"",
      "parser": "sarif",
      "ratchetMode": "baseline-fingerprint"
    },
    {
      "id": "lint",
      "command": "npm exec --no -- eslint --format json .",
      "parser": "eslint-json",
      "ratchetMode": "diff-lines"
    },
    {
      "id": "dependency-boundaries",
      "command": "npm exec --no -- depcruise --config \"${packDir}/checks/dependencies.cjs\" --output-type json src",
      "parser": "depcruise-json",
      "ratchetMode": "baseline-fingerprint"
    },
    {
      "id": "types",
      "command": "npm exec --no -- tsc --noEmit --pretty false",
      "parser": "tsc",
      "ratchetMode": "baseline-fingerprint"
    },
    {
      "id": "migration-layout",
      "command": "node \"${packDir}/checks/migration-layout.mjs\"",
      "parser": "vega-json",
      "ratchetMode": "diff-files"
    },
    {
      "id": "licenses",
      "command": "npm run --silent check:licenses",
      "parser": "exit-code",
      "ratchetMode": "baseline-fingerprint"
    }
  ],
  "tests": {
    "unit": { "command": "npm test" },
    "integration": {
      "command": "node --env-file=.env.test \"${packDir}/tests/integration.mjs\"",
      "isolatedCommand": "node --env-file=.env.test \"${packDir}/tests/integration.mjs\" --isolated",
      "scrubEnv": ["DATABASE_URL", "API_TOKEN"],
      "requireEnvFile": { "path": ".env.test", "equals": { "APP_ENV": "test" } },
      "readOnlyWorktree": true
    },
    "e2e": { "command": "npm run test:e2e" },
    "migration-check": { "command": "npm run test:migrations" },
    "security": { "command": "npm run test:security" }
  },
  "verify": {
    "config": "ui/playwright.config.mjs",
    "command": "npm exec --no -- playwright test --config \"$SVEGA_VERIFY_CONFIG\" --output \"$SVEGA_ARTIFACT_DIR\" --reporter=json",
    "env": { "CI": "true" }
  },
  "contract": {
    "openApiSpec": "api/openapi.json",
    "routeExtractor": "node \"${packDir}/api/routes.mjs\""
  },
  "formalDir": "formal",
  "reviewCriteria": [
    {
      "id": "catalog-compatibility",
      "title": "Preserve the catalog interface",
      "description": "Demonstrate that existing clients still accept the changed response shape.",
      "severity": "blocking",
      "enforce": "default"
    }
  ]
}
```

### Custom check output

`${packDir}` expands to the directory of the pack that defines the command. Checks run from the target worktree by default. Set `cwd` to a directory inside that worktree if a tool needs a different working directory. Emit absolute or repository-relative finding paths so the ratchet can match the Git diff.

Resolve pack-bundled dependencies from the pack script. For target-project dependencies, use `createRequire(join(targetPackageDir, 'package.json'))` from `node:module` and `node:path`. In a monorepo, set `targetPackageDir` to the package root that owns the dependency. Some ESM-only packages need an ESM import instead of `require()`.

Use `sarif` for SARIF 2.1.0, `eslint-json` for ESLint's JSON formatter, `depcruise-json` for dependency-cruiser's JSON output, and `tsc` for TypeScript diagnostics. With `vega-json`, print a findings array or an object with a `findings` array. Use `exit-code` for commands that report pass or fail by exit status. A nonzero exit then produces a single finding without a source location.

```json
{
  "findings": [
    {
      "ruleId": "migration-name",
      "file": "db/migrations/add_item.sql",
      "line": 1,
      "severity": "error",
      "message": "Prefix the migration filename with its version."
    }
  ]
}
```

If a tool crashes, write the reason to stderr, exit nonzero, and emit no valid `vega-json` findings report. Vega reports `status: "error"` in that case. A synthetic `severity: "error"` finding with a path such as `.` or `src` can be filtered by `diff-files` and yield a pass. During adoption, run a passing case, a known violation, and a tool failure such as a missing dependency.

### Ratchet modes

| Mode | Use when |
| --- | --- |
| `diff-lines` | A finding belongs to a specific changed line. |
| `diff-files` | A rule is file-local in a brownfield repository. Existing violations inside a touched file still block. |
| `baseline-fingerprint` | A check spans the whole repository, such as type, dependency, or cross-file analysis. This is the default for custom checks. |

Use `baseline-fingerprint` for locationless `exit-code` checks. Both diff modes filter out `file: "."`. Run `svega baseline --update` on a clean checkout of the base before introducing changes. The command snapshots findings in the current worktree, so updating after a change can baseline its new failures.

### Tests and UI verification

Run `svega test --mode <name> [--isolated]`. Mode names are keys in `tests`. The `--isolated` flag selects `isolatedCommand`, and the script provides the isolation. Environment variable overrides alone cannot isolate tests that read `.env*` files directly.

`requireEnvFile` checks the listed values in a worktree env file before the command starts. The command loads the file itself, as shown by `--env-file`. `scrubEnv` removes listed variables from the inherited environment before `tests.<name>.env` is applied. [Test execution controls](../../../SECURITY.md#test-execution-controls)

On macOS, `readOnlyWorktree` denies worktree writes for host commands. Setting it to `false` permits tools to write codegen output or temporary config bundles there. To keep the worktree untouched, direct tool output and caches to external paths or run in external scratch space.

`svega verify` uses `verify.config` as its Playwright configuration. Validate pack-relative configs with `svega pack validate <dir-or-archive>`. For compatibility, external absolute configs are accepted by pack validation and resolved when you run verification. When `verify.command` is present, it runs from the worktree with `verify.env` and the external evidence paths. Use `SVEGA_VERIFY_CONFIG`, `SVEGA_ARTIFACT_DIR`, and `SVEGA_REPORT_PATH` in a custom runner. Handle `SVEGA_SPEC_FILTER` if the command supports `--spec` selection.

### Static and backend API contracts

`contract.openApiSpec` resolves relative to the declaring pack directory. Run `svega pack validate <dir-or-archive>` to check the asset. Standalone manifest distributions contain only the manifest, so bundle pack-relative specs and verify configs with the pack directory. To check the target repository's `swagger.json` under `clientRoot`, omit `contract.openApiSpec`. To select another file, run `svega contract --spec <file>` with a path relative to the caller's working directory or an absolute path.

Run `svega contract --api-cwd <dir>` to scan backend source. If `contract.routeExtractor` is configured, the command runs from the API directory, or from the client root when no API directory is given. Have it print a JSON route array such as `[{"method":"GET","path":"/catalog/{id}"}]`. With backend routes and a spec, the runner reports routes missing on either side. Executable pack commands require Repository Trust approval. [Repository Trust](../../../SECURITY.md#repository-trust-model)

### Quint model drift

Place each model under `formalDir`. Save this example as `formal/manifest.json` next to `catalog.qnt`. Set `syncedCommitSha` to the target repository commit that the model describes. Paths in `coveredFiles` are relative to that repository's root.

```json
{
  "specs": [
    {
      "id": "catalog",
      "file": "catalog.qnt",
      "coveredFiles": ["src/catalog", "src/inventory.ts"],
      "syncedCommitSha": "0123456789abcdef0123456789abcdef01234567"
    }
  ]
}
```

Run `svega formal --spec catalog`. When both drift fields are set, `svega` compares covered paths with the synced commit and includes staged, unstaged, and untracked changes. Review the drift, update the model as needed, then record the commit it now covers.

## Distribution sources

| Storage | Example source |
| --- | --- |
| Repository directory | `.svega/packs/catalog` |
| Local config directory | An absolute path such as `"${XDG_CONFIG_HOME:-$HOME/.config}/svega/packs/solo"` |
| Public or private Git | `'git+https://git.example.org/platform/policy.git#ref=v1.2.0&path=packs/org'` |
| npm | `npm:@example/catalog-policy@1.2.0` |
| HTTPS | `https://packages.example.org/policy/org-security-v1.2.0.tgz` |
| S3 | `s3://example-policy/packs/org-security-v1.2.0.tgz` |
| GCS | `gs://example-policy/packs/org-security-v1.2.0.tgz` |
| Custom resolver | `policy:catalog/v1.2.0` with `policy` configured in `packResolvers` |

Use `svega pack bundle` with the source directory and a `.tgz` output path outside that directory. Publish the generated archive and its `.sha256` sidecar to the release location. Register the versioned URI with `svega pack add <source> --sha256 <hash>` using the hash from a trusted release record. HTTPS, S3, and GCS sources use the same bundle format. S3 and GCS need the corresponding cloud CLI and credentials. Private HTTPS headers can refer to environment variables using `env:VARIABLE_NAME`.

For a custom resolver, configure the scheme and command argument array in the global config. Review the resolver executable and keep credentials in the environment or the platform credential store.
