---
name: svega-verify
description: Verify an existing change with scoped Vega checks, repository tests, and independent review against the active Policy Packs.
---

# Verify a repository change

1. Run `svega context --json` from the target worktree. Identify the intended base, changed files, stack, and applicable policy. Read the `pre-pr` and `any` conventions and note the blocking `reviewCriteria`.
2. Run `svega check --base "$base_sha"` after setting `base_sha` to the intended base commit. Read the check statuses and blocking findings. Pack parsers such as `sarif`, `eslint-json`, and `vega-json` turn tool output into findings. The check's `ratchetMode` compares them with changed lines, changed files, or baseline fingerprints.
3. Run the smallest applicable pack test mode with `svega test --mode <name> [--isolated]`. Use `--isolated` when the selected mode has an `isolatedCommand`. `requireEnvFile` requires exact values in a worktree env file before the run, and `scrubEnv` removes listed inherited variables. Check the platform limits of `readOnlyWorktree` before relying on it. Repository Trust applies to pack checks, `tests` commands, `verify.command`, and `contract.routeExtractor`. Report blocked commands with their origins. [Repository Trust and test controls](../../SECURITY.md#repository-trust-model)
4. Select specialized checks when the change affects their inputs.

   | Change | Evidence |
   | --- | --- |
   | API calls, backend routes, or an OpenAPI document | Run `svega contract` with the configured spec or `--spec <file>`. Use `svega contract --api-cwd <dir>` for backend routes. Check the call count, findings, and any reported drift between backend routes and the spec. |
   | Browser behavior | Run `svega verify` with the pack's `verify` configuration and the relevant `--spec` filter. Use `--dry-run` to preview the invocation. Review the report and artifacts in the external cache. |
   | A modeled invariant | Run `svega formal --spec <id>` on the affected Quint model. Treat a counterexample as a failure. Resolve drift or an inconclusive result before claiming the invariant was verified for the change. |

5. Review the exact diff against the user request, required checks, and repository policy. For a mission, run `svega mission gate --run-id "$run_id" --job-id "$job_id"` and give the independent verifier the gate evidence and exact candidate tree. Rerun verification when the tree changes.
6. Report the base and reviewed change, the commands and results, blocking findings with file references, and any checks left unverified. Keep evidence under `SVEGA_CACHE_DIR`. Verification requires no MCP server.
