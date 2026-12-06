# Vega help recipes

Choose one recipe and adapt it to the user's repository or worktree. The READMEs cover the primary CLI commands. Run `svega --help` for the complete command list.

## Install the skill suite in detected hosts

From the intended environment, run the initializer. Reload the host's skill discovery if `/svega` is missing immediately after setup.

```sh
svega init
```

## Start repository work

Replace the example change and acceptance criterion with the user's task.

```text
/svega Fix the parser's handling of empty input. Add a regression test and report the gate results.
```

## Turn team guidance into a pack

Replace the scope and the evidence sources as needed.

```text
/svega-pack Draft a team Policy Pack from our repository instructions and PR template. Ask me which rules must be locked and which review evidence is required before scaffolding.
```

Running `svega pack bundle` or extracting a pack archive requires `tar` on `PATH`.

## Turn pstack on

With `poteto-mode` installed, set the global preference. A repo setting, CLI override, or environment variable can take precedence.

```sh
svega config set pstack on
```

## Turn pstack off

Set `SVEGA_PSTACK=0` to disable `pstack` for every invocation in that environment. Pass `--no-pstack` to `context`, `doctor`, `init`, or `mission` to disable it for one invocation. For a repository preference, set `{"pstack":{"enabled":false}}` in `.svega.json`. The environment takes precedence over the flag, the repository setting, and the global preference. To inspect which setting applies, check `pstack.source` in `svega context --json`.

```sh
svega config set pstack off
```

## Approve Repository Trust

Inspect `.svega.json`, the resolved Policy Pack sources, and executable settings in `checks`, `tests`, `verify.command`, and `contract.routeExtractor`. To approve the current repository configuration after review, run the command below. Executable pack sources also need an approved source and a verified checksum pin. Review any config or pin change before approving it. [Repository Trust](../../../SECURITY.md#repository-trust-model)

```sh
svega trust approve
```

## Run a ratcheted check

Use the intended Git base. Review the blocking findings from the pack's `sarif`, `eslint-json`, or `vega-json` checks. Each configured `ratchetMode` selects findings by changed line, changed file, or baseline fingerprint.

```sh
svega check --base HEAD
```

## Run an isolated test mode

Choose a mode from the resolved pack. The example assumes `integration` defines `isolatedCommand`. Create the worktree env file required by `requireEnvFile` with the expected test values. Check which inherited variables `scrubEnv` removes and how `readOnlyWorktree` applies on the host. [Test execution controls](../../../SECURITY.md#test-execution-controls)

```sh
svega test --mode integration --isolated
```

## Check backend routes against client calls

Run from the client worktree and replace `./backend` with the backend source directory. The runner checks client methods and paths against the discovered routes. A pack can add routes using an approved extractor. If a spec is configured, check the report for drift between the spec and backend routes.

```sh
svega contract --api-cwd ./backend
```

## Preview pack UI verification

Use the resolved pack's `verify.config` and check the planned invocation. Review and approve the executable origin when the pack defines a custom command.

```sh
svega verify --dry-run
```

## Run a parallel PR fleet

Set the PR scope, concurrency, attempt budget, and allowed landing mode. Start with the following prompt or follow the playbook from your terminal. [Inverted Pyramid Autopilot](../../svega-autopilot/SKILL.md)

```text
/svega-autopilot Scout two independent parser fixes. Reproduce each before dispatch, use one low-cost owner per PR, and require an independent live verdict. Hand off verified PRs in stack mode. Report merged PRs, revert rate, first-pass yield, and cost per merged PR.
```

Use `svega fleet audit` to identify stalled owners. Set `item`, `new_owner`, and `new_model` for the replacement and run `svega fleet update --id "$item" --owner "$new_owner" --model "$new_model"`. Set `pr` to the PR number. In the candidate worktree, run `svega verdict check --pr "$pr"` after a rebase. For a stack, set `stack_base` to the parent ref and run `svega land check --mode stack --pr "$pr" --base "$stack_base"`. Hand off the verified stack with `svega land merge --mode stack --pr "$pr" --base "$stack_base"`. Use `svega fleet ketchup` for handoff and `svega fleet metrics` for the KPI report.

For an overnight run, give the schedule an explicit scope and time. Generate a nightly cron audit at 02:00 with `svega schedule --target cron --mode nightly-audit --hour 2 --minute 0`.

```text
/svega-autopilot Prepare a nightly audit for this repository at 02:00 local time. Scout for bugs and technical debt, limit the candidates to two, and show the schedule and operator brief for review.
```

## Turn a repeat mistake into a rule

Mine the target repository, confirm a class against the original evidence, and test the enforcement before removing prose. If the host does not list `/svega-evolve`, open the bundled playbook and run its CLI steps. [Self-evolution playbook](../../svega-evolve/SKILL.md)

```sh
svega evolve mine --json
```

After applying a rule to a registered pack, review the manifest diff and registered sources before running `svega pack sync --force` to refresh the pins.

```text
/svega-evolve Choose one confirmed mistake class. Prove the strongest effective rule against a past failure, then identify instructions the rule makes redundant.
```

## Troubleshoot setup and gate failures

For installation or prerequisite failures, start with the diagnostic report. For a gate failure, use the failing check and its first actionable finding. For an unexpected policy rule, inspect the resolved policy and its origin with `svega pack explain`. Return the one command that matches the symptom.

```sh
svega doctor
```
