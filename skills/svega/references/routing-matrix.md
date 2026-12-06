# Execution routing

Use the host and worktree capabilities shown by `context.harnesses`, `context.orchestrators`, and the host's current tool inventory. Use `context.routing` and the mission's resolved targets to identify the intended builder and verifier. Detection indicates availability and leaves the user's authorization in force.

| Work | Route | Dispatch |
| --- | --- | --- |
| One focused change or deterministic check | Active session | Work directly in the target worktree. |
| Independent jobs in the same agent host | `harness-native` | Use the current host's worker tool when available. |
| Jobs that need different agent hosts or models | `orchestrator-native` | Use the orchestrator's worker API with the assigned agent and the exact prepared worktree. |
| Authorized scheduled work or CI | `headless` | Set `jobs` to a bounded job manifest and run `svega mission run --jobs "$jobs"` with configured Builder and Verifier targets. |

A prepared worktree is the handoff contract. Give the worker the exact path and verify the launch receipt or worker's reported working directory before edits. If a native route cannot use the prepared path, choose another permitted route or run the job directly in that path. Report an unavailable independent verifier as a blocker for approval.

Workers can run in parallel when their jobs have independent inputs. Sequence jobs when a later job needs an earlier job's output, and prepare downstream work from the chosen base once the dependency is ready.

## Route PR ownership and policy evolution

Give each PR one owner and require a reproduction or a finish contract before dispatch. The owner repairs deterministic findings in the prepared worktree. Assign live verification to a separate worker once the candidate passes the gate. Use a headless runner with separate Builder and Verifier targets for scheduled work. In the commands below, set `pr` to the PR number and use the candidate worktree. [Inverted Pyramid Autopilot](../../svega-autopilot/SKILL.md)

| Work | Route |
| --- | --- |
| Decide whether to carry a live verdict after a rebase | Run `svega verdict check --pr "$pr"`. Send a changed patch to an independent Verifier and any gate loosening to Root for a countersign. |
| Supervise owners and report results | Run `svega fleet audit` and replace stalled owners. Set `item`, `new_owner`, and `new_model` for the replacement, then run `svega fleet update --id "$item" --owner "$new_owner" --model "$new_model"`. Use `svega fleet ketchup` for handoff and `svega fleet metrics` for delivery metrics. |
| Land a verified PR | Run `svega land check --mode full --pr "$pr"` against current trunk. For a stack, set `stack_base` to the parent ref and run `svega land check --mode stack --pr "$pr" --base "$stack_base"`. Follow the playbook for the authorized merge or stack handoff. |
| Prevent a recurring mistake | Run `svega evolve mine --json` and route one mistake class to the code or Policy Pack owner. [Self-evolution playbook](../../svega-evolve/SKILL.md) |

## Route verification by capability

| Policy Pack capability | Command | Evidence |
| --- | --- | --- |
| Ratcheted `checks` | `svega check` | `sarif`, `eslint-json`, and `vega-json` reports become findings. The check's `ratchetMode` selects findings by changed lines, changed files, or baseline fingerprints. |
| Named `tests` mode | `svega test --mode "$mode"` | Set `mode` to a name from the resolved pack. Use `--isolated` when the mode provides an `isolatedCommand`. |
| UI `verify` | `svega verify` | The runner uses the pack's configuration, environment, and optional `verify.command`. |
| API `contract` | `svega contract --api-cwd "$api_dir"` | Set `api_dir` to the backend source directory. The runner can use `contract.routeExtractor` to add routes. Use `contract.openApiSpec` for static checking and spec drift. |
| Quint `formalDir` | `svega formal` | The report includes model results and drift for covered files with a recorded sync commit. |

Before routing tests, check the selected mode's `requireEnvFile` values, `scrubEnv` list, and `readOnlyWorktree` platform limits. For pack-defined checks, `tests`, `verify.command`, and `contract.routeExtractor`, verify the trust of each executable origin. Carry the same requirements into the worker's prepared worktree. [Repository Trust and test controls](../../../SECURITY.md#repository-trust-model)
