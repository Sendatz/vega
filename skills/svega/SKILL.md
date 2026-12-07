---
name: svega
description: Use Vega to plan, build, fix, refactor, or verify repository changes under the active Policy Packs and repository conventions. Route parallel work and autonomous missions.
---

# Work with Vega

## 1. Read the current context

From the target worktree, run `svega context --json`. Read `repo` for the repository and scope, `pstack` for the discipline, and `policy` and `conventions` for requirements. Check `repoSkills` and `extensions` for guidance relevant to this stage. Check `execution`, `harnesses`, `routing`, and `orchestrators` for the recommended dispatch route, and `outcomes` for prior evidence. Use the CLI on demand for deterministic context and checks. The skill suite requires no MCP server.

## 2. Select the working discipline

Use `context.pstack.enabled` to choose the discipline.

- When `true`, load `poteto-mode` from `pstack.skillPath` or the host's skills, then read `pstack.adapterPath` when present. Load companions as needed. Use `architect` for design, `blast-radius` for change impact, `interrogate` for adversarial review, `arena` for competing implementations, and `ketchup` to resume prior work. If `poteto-mode` is unavailable, continue with the [standalone discipline](references/standalone-discipline.md) and report the missing skill.
- When `false`, read the [standalone discipline](references/standalone-discipline.md). This covers a missing installation in auto mode and explicit opt-outs via `svega config set pstack off`, `.svega.json` with `{"pstack":{"enabled":false}}`, `SVEGA_PSTACK=0`, or `--no-pstack`.

## 3. Apply policy and conventions

Before editing and before finalizing a PR, read the applicable conventions and review the resolved policy. Vega layers core defaults, `personal`, `org`, `team`, `product`, and `project` packs, then the `repo` overlay. Use the origins and `lockedRuleIds` in `context.policy` to explain effective rules. Honor locked rules and check `reviewCriteria` alongside the repository's acceptance criteria. Load relevant `repoSkills` and extension guidance for the current stage. Executable configuration requires matching Repository Trust approval.

## 4. Choose an execution route

Handle focused changes in the active session. For authorized parallel, cross-agent, or autonomous work, follow `context.execution`:

- When `execution.recommendedMode` is `orchestrator-native` (for example, `orca` is available), load `execution.companionSkill` when present (such as `orchestration`) and launch workers through the orchestrator's native API with `execution.worktreeOwnership === "external"`. Never bypass the orchestrator in an interactive session by spawning raw agent CLIs (`opencode run`, `claude -p`, `codex exec`, `cursor-agent`, `gemini`) or `svega run` / `svega mission run` from a shell command.
- When `execution.orchestrator` is `git-worktree` (no external orchestrator is installed), use host-native subagents (`harness-native`) for same-host work, or Vega's isolated worktree runners (`svega mission prepare`, `svega run`, `svega mission run`) when cross-agent or headless execution is authorized. [Execution routing](references/routing-matrix.md)

Use `svega-autopilot` to reproduce bugs, supervise PR owners through deterministic repair, verify behavior independently, and land verified changes. Audit progress with `svega fleet audit`. For the PR number in `pr`, check the current branch's evidence with `svega verdict check --pr "$pr"` and evaluate trunk impact with `svega land check --mode full --pr "$pr"`. [Inverted Pyramid Autopilot](../svega-autopilot/SKILL.md)

For a recurring mistake, mine the evidence with `svega evolve mine --json` and follow `svega-evolve` to prove a Policy Pack rule on a past failure and delete redundant instructions. [Turn repeated mistakes into policy](../svega-evolve/SKILL.md)

Use `svega-verify` for verification alone, `svega-help` for usage questions, and `svega-pack` for Policy Pack authoring.
