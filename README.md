# `@sendatz/vega`

[日本語](README.ja.md)

`svega` checks AI-assisted changes from outside the target repository. Run it from the CLI, use it through your coding agent, or run an isolated Builder/Verifier workflow.

## Quickstart

Install Node.js 22 or later and Git on Linux or macOS (native Windows support is tracked in [#6](https://github.com/Sendatz/vega/issues/6)). Once the package is published to npm, install it globally.

```sh
npm install -g @sendatz/vega
```

To install from source:

```sh
git clone https://github.com/Sendatz/vega.git vega
cd vega
npm ci
npm run build
npm link
```

In the Git worktree you want to verify, run `svega init` to install skills for detected coding agents. Run `svega context` to inspect the detected stack, Git base, and changed scope. Run `svega check` to verify the change. Run `svega doctor` to inspect available tools and integrations.

## Zero-touch external deterministic gate

`svega check` uses the Git diff to identify changed files and lines. Depending on the check, the ratchet flags diagnostics in changed code or compares diagnostic fingerprints with a baseline. The suppression audit flags suppression directives added or changed in the diff.

The gate keeps generated config, caches, locks, and evidence outside the target worktree. The default cache is `~/.cache/svega`, or `$XDG_CACHE_HOME/svega` when set. Use `SVEGA_CACHE_DIR` to select another external directory. User settings live in `~/.config/svega` or `$XDG_CONFIG_HOME/svega`.

## Hierarchical, pluggable Policy Packs

`svega` layers Policy Packs in this order after its built-in defaults.

`personal` → `org` → `team` → `product` → `project` → `repo`

Each `svega-pack.json` manifest can define guards, checks, named test modes, UI verification, API contracts, and Quint models. Packs can also supply workflow hooks, skills, conventions, and review criteria. The `repo` layer is the repository overlay. In a governance pack, `enforce: "locked"` keeps project and repository overlays from overriding or disabling a protected rule. A plain `guard.protectedPaths` pattern such as `ops/production` also protects nested files with the default `matchMode: "auto"`.

Load packs from an in-repo path, an external local path (`file:`), Git (`git+https://` or `git+ssh://`), npm (`npm:`), HTTPS, Amazon S3 (`s3://`), Google Cloud Storage (`gs://`), or a custom resolver configured by scheme. Use `/svega-pack` to scaffold a pack and `svega pack explain` to inspect the resolved policy. [Policy Pack templates](skills/svega-pack/references/pack-templates.md)

Bundling with `svega pack bundle` or extracting a pack archive requires `tar` on `PATH`.

### Run pack capabilities

- `svega check` parses custom findings from formats such as SARIF (`sarif`), ESLint JSON (`eslint-json`), and Vega JSON (`vega-json`). Each check's `ratchetMode` selects findings by changed lines, changed files, or baseline fingerprints.
- Set `mode` to a name in `tests`, such as `unit`, `integration`, or `migration-check`, and run `svega test --mode "$mode"`. Add `--isolated` when the mode defines an `isolatedCommand`. `requireEnvFile` checks exact values before launch, `scrubEnv` removes listed inherited variables, and `readOnlyWorktree` denies worktree writes for host commands on macOS. Direct Docker commands and other platforms need their own filesystem isolation. [Test execution controls](SECURITY.md#test-execution-controls)
- `svega verify` uses the pack's Playwright configuration and environment. A pack can supply `verify.command` to run its own UI verification command.
- Set `openapi_spec` to the spec path and run `svega contract --spec "$openapi_spec"` to check client methods and paths. To scan backend routes, set `api_dir` to the backend source directory and run `svega contract --api-cwd "$api_dir"`. A pack can provide `contract.routeExtractor` for other route sources. If a spec is present with backend routes, the runner reports drift.
- `svega formal` verifies the Quint models in `formalDir` and reports drift when covered files change after the model's synced commit.

Repository Trust applies to executable settings, including custom checks, `tests` commands, `verify.command`, and `contract.routeExtractor`. [Repository Trust Model](SECURITY.md#repository-trust-model)

## Zero-MCP workflow for coding agents

Use `/svega` to start with the current change and load the relevant skills and conventions as needed. Safety hooks check commands and edits at supported agent events. The agent calls the CLI on demand and can delegate to host-native or orchestrator-native subagents. Skills, hooks, and the CLI require zero MCP servers.

`svega` detects `pstack` automatically. Set `SVEGA_PSTACK=0` to disable it for all invocations in that environment. To disable it for one invocation, pass `--no-pstack` to `context`, `doctor`, `init`, or `mission`. Set the global preference with `svega config set pstack off`. The environment takes precedence over CLI flags, repository settings, and the global preference.

## Inverted Pyramid Autopilot

Put codebase structure and deterministic Policy Pack checks first. Give each small PR a low-cost owner who can repair gate failures. Deterministic checks use zero model tokens.

1. Use `svega scout` to find candidates. Reproduce each bug or write an observable finish contract before dispatch. Stop work that lacks a reproducible failure or a safe verification path.
2. Give each independent PR an isolated worktree. For headless execution, set `jobs` to the manifest and run `svega mission run --jobs "$jobs"`. Detect stalled owners with `svega fleet audit`. Set the fleet item ID and replacement assignment in `item`, `new_owner`, and `new_model`, then run `svega fleet update --id "$item" --owner "$new_owner" --model "$new_model"`.
3. After the gate passes, have an independent Verifier exercise the change and record live evidence. Set `pr` to the PR number. After a rebase onto trunk, run `svega verdict check --pr "$pr"` from the candidate worktree. A verdict can carry when the stable patch ID, exact delta fingerprint, and effective policy match. The policy owner must countersign gate loosening.
4. Fetch current trunk and run `svega land check --mode full --pr "$pr"`. For a stacked PR, set `stack_base` to the parent ref and run `svega land check --mode stack --pr "$pr" --base "$stack_base"`. Hand off a verified stack with `svega land merge --mode stack --pr "$pr" --base "$stack_base"`. If full landing is authorized and trunk uses a merge queue, run `svega land merge --mode full --pr "$pr" --merge-queue`. Track the item as merged after GitHub confirms the merge.
5. Read the 30-second operator brief with `svega fleet ketchup`. Use `svega fleet metrics` to compare merged PRs, revert rate, first-pass yield, and cost per merged PR.

Open `/svega-autopilot` in a supported host or follow the CLI playbook. Generate a nightly cron audit at 02:00 with `svega schedule --target cron --mode nightly-audit --hour 2 --minute 0`. Review mission outcomes with `svega digest`. [Inverted Pyramid Autopilot playbook](skills/svega-autopilot/SKILL.md)

## Turn recurring mistakes into policy

Run `svega evolve mine --json` to find repeated mistakes in reverts, fix commits, and rejected work. Set `pack` to the external pack path and `class_id` to the reviewed mistake class. Apply it with `svega evolve apply --pack "$pack" --ids "$class_id"` and prove that the rule catches a past failure. If the pack is registered, review the diff and confirm the registered sources before running `svega pack sync --force` to refresh their pins. Use `svega evolve audit-prose` to find instructions the rule makes redundant. [Self-evolution playbook](skills/svega-evolve/SKILL.md)

## CLI reference

The table lists the primary CLI commands. Run `svega --help` for the complete list.

| Command | Purpose |
| --- | --- |
| `svega init` | Initialize `svega` for your environment. |
| `svega context` | Show the detected stack, Git base, and changed scope. |
| `svega check` | Run deterministic checks and compare findings with the baseline. |
| `svega test --help` | Show options for named test modes and isolated execution. |
| `svega verify` | Run Playwright verification and collect evidence. |
| `svega contract --help` | Show options for checking client paths and methods against OpenAPI or backend routes. |
| `svega formal` | Run Quint formal verification. |
| `svega pack` | Manage Policy Packs and explain the resolved policy. |
| `svega config` | Inspect or update user settings, including `pstack`. |
| `svega trust` | Inspect, approve, or revoke repository trust and manage trusted pack sources. |
| `svega scout` | Identify candidate jobs for a mission. |
| `svega mission --help` | Show options to prepare, gate, finalize, or run a Builder/Verifier mission. |
| `svega verdict` | Record and check independent live verdicts and countersign gate loosening. |
| `svega fleet` | Track PR owners, audit progress, and report delivery metrics. |
| `svega land --help` | Show options to check trunk impact and merge or hand off a verified PR. |
| `svega evolve` | Mine repeated mistakes, apply Policy Pack rules, and audit redundant prose. |
| `svega digest` | Summarize mission outcomes from the outcome trail. |
| `svega schedule --help` | Show the targets and modes for recurring runs. |
| `svega agents` | Inspect agent capabilities and select Builder and Verifier routes. |
| `svega scope` | Manage which repositories and directories `svega` covers. |
| `svega extend` | Inspect extensions supplied by Policy Packs. |
| `svega install` | Install skills and safety hooks for supported coding agents. |
| `svega doctor` | Check prerequisites and integration availability. |
| `svega orchestrators` | List detected worktree and agent orchestrators. |
| `svega baseline` | Inspect or manage cached baselines. |
| `svega log` | Read the audit log. |

## Project policies

- [Security policy and private vulnerability reporting](SECURITY.md)
- [Contributing guide](CONTRIBUTING.md)
- [Release notes](CHANGELOG.md)

`@sendatz/vega` is licensed under the Apache License, Version 2.0 (Apache-2.0). [License text](LICENSE)
