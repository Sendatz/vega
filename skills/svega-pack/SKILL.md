---
name: svega-pack
description: Turn individual or shared repository guidance into a hierarchical Vega Policy Pack and verify its effective rules.
disable-model-invocation: true
---

# Author a Policy Pack

1. **Choose the scope.** Use `personal` for individual preferences, `org` for shared governance, `team` for team rules, `product` for requirements shared across a product, or `project` for one project. Identify any parent pack to list in `extends`. Keep repository-only overrides in `.svega.json`.
2. **Choose storage and delivery.** Use `~/.config/svega/packs/` for local packs. For shared delivery, choose a public or private Git repository, an npm package, a bundle for HTTPS, S3, or GCS via `svega pack bundle`, or a configured custom resolver. Read the matching [starter template and distribution notes](references/pack-templates.md).
3. **Gather evidence and interview the owner.** Read repository instructions, CI configuration, PR templates, and recent fixes in `git log`. Agree on protected paths, blocked commands, and required evidence. Record a reason and a safe next command for each guard. Set `reviewCriteria` severity to `blocking` or `advisory`.
4. **Choose capabilities.** Use the fields below to translate the agreed policy into `svega-pack.json`. Use `enforce: "locked"` on mandatory governance guards, checks, or test modes so project and repository layers cannot override or disable them.
5. **Scaffold and test.** Use an external directory such as `~/.config/svega/packs/<id>`. Run `svega pack init <id> --scope <scope> --out ~/.config/svega/packs/<id>`. Add the capabilities and run `svega pack validate <dir>` on that directory. If your team maintains the pack in a repository, scaffold and validate it outside the worktree, then explicitly copy the reviewed manifest into `.svega/packs/<id>/`. Use `svega pack test-guard <dir> --write <path>` with a protected path, a nested path, and a nearby allowed path. Pass blocked commands as test data with `--command <cmd>`.
6. **Register and explain.** Register the parent and child sources with `svega pack add`. Verify the checksum against the intended release. From a consumer repository, use `svega pack explain` to check applied packs, capability origins, locked rules, and review criteria. Review executable content and its trust requirements before running it. Keep publishing and trust changes within the user's authorization. [Repository Trust](../../SECURITY.md#repository-trust-model)
7. **Record adoption or a real run failure.** When you adopt a pack or fix a failure encountered during a run, pick one owner (target code, private pack, Vega core, environment, or unknown). Keep pack and tool failures out of `svega evolve apply`. Verify each changed capability with a passing case, a known violation, and a tool failure such as a missing dependency. Use this format for one line in the pack change's existing completion summary.

   `symptom & repro command / owner / fix & positive+negative results / upstream disposition (local-only reason or OSS candidate)`

   For an OSS candidate, build a minimal synthetic reproducer before proposing an upstream issue or PR. Strip private paths, repository names, secrets, and raw logs. Leave submission to the user.

## Capability fields

| Field | What to define |
| --- | --- |
| `guard.protectedPaths` | A repository-relative path such as `ops/production`. With the default `matchMode: "auto"`, a plain directory path covers the directory and every nested file. |
| `checks` | A command, a `parser` that matches its output, and a `ratchetMode` for changed lines, changed files, or baseline fingerprints. Use `${packDir}` in commands that call pack-bundled scripts. |
| `tests` | A map keyed by mode name, such as `unit` or `migration-check`. Set `command` for normal runs and `isolatedCommand` for `--isolated`. Add `requireEnvFile`, `scrubEnv`, and `readOnlyWorktree` when the mode needs those controls. |
| `verify` | A Playwright `config` and optional `command` and `env` for UI verification. `svega pack validate` checks pack-relative configs. External absolute paths are resolved when you run `svega verify`. |
| `contract` | A pack-relative `openApiSpec` for static checks or a `routeExtractor` command that prints backend routes as JSON. Validate bundled specs with `svega pack validate <dir-or-archive>`. Use both fields to detect drift between the backend and the spec. |
| `formalDir` | A directory of Quint models and a `manifest.json` that records `coveredFiles` and `syncedCommitSha` for each model that tracks implementation drift. |

Use the templates for complete manifests, command output formats, and platform limits for test controls. [Policy Pack templates](references/pack-templates.md)
