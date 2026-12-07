# Execution routing

Use `context.execution`, `context.harnesses`, `context.orchestrators`, and the host's current tool inventory. Use `context.routing` and the mission's resolved targets to identify the intended builder and verifier. Detection indicates availability and leaves the user's authorization in force.

| Work | Route | Dispatch |
| --- | --- | --- |
| One focused change or deterministic check | Active session | Work directly in the target worktree. |
| Orchestrator available (`execution.recommendedMode === "orchestrator-native"`) | `orchestrator-native` | Load `execution.companionSkill` when present (for example `orchestration` for Orca) and dispatch workers through the orchestrator's native API. Let the orchestrator create and own worker worktrees (`worktreeOwnership: "external"`). |
| No external orchestrator, same agent host (`execution.orchestrator === "git-worktree"`) | `harness-native` | Use the current host's native worker/subagent tool with a Vega-prepared worktree under `SVEGA_CACHE_DIR` (`worktreeOwnership: "vega"`). |
| No external orchestrator, cross-agent delegation, or authorized CI/scheduled work | `headless` | Run `svega run`, `svega batch`, or `svega mission run --jobs "$jobs"` with configured Builder and Verifier targets in Vega-managed isolated worktrees. |

## Worktree ownership and fallback discipline

- **With an orchestrator (`execution.shellCliDispatch === "headless-only"`):** Do not create hidden checkouts under `SVEGA_CACHE_DIR` before launching an orchestrator worker, and never fall back to running `opencode run`, `claude -p`, `codex exec`, `svega run`, or `svega mission run` via a shell command in an interactive session. If an orchestrator launch rejects an option or agent constraint (for example, Orca requires an existing worktree and no `--effort` when passing `--model` to `opencode`), fix the orchestrator call (use an existing worktree or create one via the orchestrator first and omit unsupported flags) or report the blocker to the user. To attach Vega mission gating to an orchestrator-managed worktree, run `svega mission prepare --mode orchestrator-native --worktree <path>` — Vega records `worktreeOwnership: "external"` and never deletes that worktree or branch on finalization.
- **Without an orchestrator (`execution.shellCliDispatch === "cross-agent-fallback"`):** Vega creates and manages isolated worktrees under `SVEGA_CACHE_DIR`. Give the worker the exact prepared path and verify the launch receipt or worker's reported working directory before edits. If a native route cannot use the prepared path, use `svega run` / `svega mission run` when authorized or run the job directly in that path. Report an unavailable independent verifier as a blocker for approval.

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
