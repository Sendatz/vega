# Spec 02 — PR 3: Readiness, honest check, authoring traps, grouped help, mission prompts

Target: `@sendatz/vega` (`svega`) at `fc3356a` (v0.1.0). Companion: `01-router-and-playbooks.md` (PR 2). PR 3 lands after PR 2 and does not require it, except section 6, which reads `skills/svega/worker.md` and `discipline.md` from PR 2.

## 0. Scope

One sentence per deliverable:

1. `svega check` and `svega context` say how much the gate covers (`bare`, `bootstrapped`, `governed`), which checks ran on nothing, and which repository commands are not gated.
2. A check that ran on zero input prints `SKIP`, never `PASS`.
3. `doctor`, `init`, and the execution route each end in one concrete next step.
4. Four Policy Pack authoring traps are closed.
5. Mission prompts start with the worker contract and require a verifier that is a different agent and exercises the real entry point.
6. `svega --help` shows seven verbs. Bare `svega` in a repository shows status.

Not in PR 3: `svega pack bootstrap` (PR 4), `svega work` (PR 5), a hard failure on bare repositories, any new runtime dependency, any MCP surface.

Every exit code that exists today is unchanged. A clean diff on a bare repository still exits 0.

## 1. Readiness

### 1.1 Types (`src/types.ts`)

```ts
export type ReadinessLevel = 'bare' | 'bootstrapped' | 'governed';

export interface CheckSkip {
  readonly kind: 'no-input' | 'disabled';
  readonly reason: string;
}

export interface VacuousCheck {
  readonly id: string;
  readonly kind: CheckSkip['kind'] | 'misconfigured';
  readonly reason: string;
}

export interface UngatedCommand {
  readonly id: string;
  readonly command: string;
  readonly from: string;
}

export type ReadinessGapId =
  | 'checks-untrusted'
  | 'no-project-checks'
  | 'unscoped-project-pack'
  | 'vacuous-check'
  | 'ungated-commands';

export interface ReadinessGap {
  readonly id: ReadinessGapId;
  readonly why: string;
  readonly fix: string;
}

export interface ReadinessReport {
  readonly level: ReadinessLevel;
  readonly gate: {
    readonly effective: readonly string[];
    readonly vacuous: readonly VacuousCheck[];
    readonly ungated: readonly UngatedCommand[];
  };
  readonly gaps: readonly ReadinessGap[];
  readonly next?: string;
}
```

`next` is absent when `gaps` is empty (`exactOptionalPropertyTypes`: omit the key, never write `undefined`).

### 1.2 Module (`src/core/readiness.ts`, layer 2)

Imports: `node:fs`, `node:path`, `../types.js`, `./extensions.js` (`suggestRepoExtensions`), `./typecheck-config.js` (section 2.3). Nothing from runners, adapters, or the CLI. Trust is decided in `cli.ts` and passed in as data, so this module never loads the trust store.

```ts
export interface ReadinessExecutable {
  readonly kind: 'check' | 'test' | 'workflow';
  readonly id: string;
  readonly commands: readonly string[];
  readonly layer: PackLayer;
  readonly packId: string;
  readonly trusted: boolean;
  readonly fix?: string;
  readonly parser?: string;
  readonly ratchetMode?: RatchetMode;
}

export interface ReadinessPack {
  readonly id: string;
  readonly layer: PackLayer;
  readonly hasMatch: boolean;
  readonly lockedRules: number;
}

export interface ReadinessInput {
  readonly worktreeRoot: string;
  readonly stack: StackId;
  readonly workspaceRoots: readonly string[];
  readonly policyPreset: PolicyPreset;
  readonly executables: readonly ReadinessExecutable[];
  readonly packs: readonly ReadinessPack[];
}

export interface ReadinessFacts {
  readonly builtins: readonly { readonly tool: GateTool; readonly skip?: CheckSkip }[];
  readonly executables: readonly ReadinessExecutable[];
  readonly packs: readonly ReadinessPack[];
  readonly detected: readonly UngatedCommand[];
  readonly scripts: Readonly<Record<string, string>>;
}

export const SETUP_NEXT_STEP = '/svega set up';

export function collectReadinessFacts(input: ReadinessInput): ReadinessFacts;
export function evaluateReadiness(facts: ReadinessFacts): ReadinessReport;
export function inspectReadiness(input: ReadinessInput): ReadinessReport;
export function scanWorkflowCommands(text: string, file: string): readonly UngatedCommand[];
export function normalizeCommand(command: string): string;
```

`collectReadinessFacts` reads the file system synchronously and read-only, like `extensions.ts`. `evaluateReadiness`, `scanWorkflowCommands`, and `normalizeCommand` are pure and carry the unit tests. `inspectReadiness` is `evaluateReadiness(collectReadinessFacts(input))`.

`ReadinessExecutable` rows come from `cli.ts`: one per `policy.checks` entry (`commands: [command]`, with its `parser` and `ratchetMode`), one per `policy.tests` mode (`commands: [command, isolatedCommand]` without the undefined ones), one per `policy.workflows` entry with `required: true`. `trusted` and `fix` come from `executableOriginTrust` (section 5.3). `ReadinessPack.lockedRules` counts the manifest entries with `enforce: 'locked'` in the same collections `mergePolicyPacks` reads to fill `lockedRuleIds`; the `core` pack is not listed.

### 1.3 Built-in probes

`collectReadinessFacts` lists the built-in tools `check` runs for the stack and probes each with the same function the runner uses:

| Stack | Built-ins | Skip probe |
| --- | --- | --- |
| `node-ts`, `nextjs`, `nestjs`, `mcp` | `tsc`, `policy`, `suppression` | `tsc`: `typecheckConfigPaths(root, workspaceRoots, false)` is empty → `{ kind: 'no-input', reason: 'no tsconfig.json or jsconfig.json at the repository or workspace roots, 0 files checked' }`. `policy`: preset `off` → `{ kind: 'disabled', reason: 'policy preset is off' }` |
| `vue` | `vue-tsc`, `policy`, `suppression` | Same, with `typecheckConfigPaths(..., true)` and reason `no tsconfig.app.json, tsconfig.json, or jsconfig.json at the repository or workspace roots, 0 files checked` |
| `flutter` | `flutter`, `suppression` | none |
| `infra` | `terraform`, `suppression` | none |
| `generic` | `js-syntax`, `suppression` | `js-syntax`: no changed `.js`/`.mjs`/`.cjs` files → `{ kind: 'no-input', reason: 'no changed JS files to syntax-check' }` (Addendum §11.1) |
| every other stack | `suppression` | none |

`depcruise` runs only when the runner finds its configuration. It is left out of the static list and out of `effective`. Its result still appears in `checks`.

### 1.4 Detected commands

`detected` is the union of two sources, deduplicated on `normalizeCommand(command)`. The `package.json` row wins a tie.

**Package scripts.** Each workflow from `suggestRepoExtensions(worktreeRoot)` becomes `{ id, command, from: 'package.json#scripts.<id>' }`. `scripts` is the raw `scripts` object of the root `package.json`, or `{}`.

**CI.** Every `*.yml` and `*.yaml` directly under `.github/workflows/`, in name order, at most 64 files and 256 KiB each, passed to `scanWorkflowCommands`. It is a line scanner with no YAML dependency:

1. A line `jobs:` at column 0 opens the jobs block. The first deeper indentation seen sets the job indent. A line at that indent matching `^[A-Za-z0-9_-]+:\s*$` sets the current job.
2. A line matching `^(\s*)(?:-\s+)?run:\s*(.*)$` yields command text. A value of `|` or `>` with an optional `+` or `-` starts a block: every following line indented deeper than the `run` key belongs to it. Any other value is one line, with one pair of surrounding quotes removed.
3. Each command line is split on `&&` and `;`. A segment is dropped when it is empty, starts with `#`, or contains `${{`. Leading `NAME=value` words and the prefixes `uv run`, `poetry run`, and `bundle exec` are removed.
4. A segment is kept when it matches a row of the exported table `GATE_COMMAND_PATTERNS`:

| Family | Kept when |
| --- | --- |
| Package script | `(npm\|pnpm\|yarn\|bun) [run] <script>` and `<script>` matches `GATE_SCRIPT_NAME` |
| JS tool | `(npx\|pnpm exec\|yarn dlx\|bunx) [--no-install\|--yes] (tsc\|vue-tsc\|eslint\|prettier\|biome\|oxlint\|vitest\|jest\|playwright\|depcruise\|knip)` |
| Make | `make <target>` and `<target>` matches `GATE_SCRIPT_NAME` |
| Rust | `cargo (test\|clippy\|fmt\|check)` |
| Go | `go (test\|vet)`, `golangci-lint run` |
| Python | `[python -m] (pytest\|ruff\|mypy\|pyright\|flake8)`, `black --check` |
| Dart | `flutter (analyze\|test)`, `dart (analyze\|format)` |
| Terraform | `terraform (fmt\|validate)`, `tflint` |

`GATE_SCRIPT_NAME` is `/^(lint|typecheck|type-check|tsc|format:check|fmt:check|fmt|test|check|verify|validate|vet|ci)([:._-].*)?$/`. `build`, `deploy`, `start`, and install verbs never match.

5. A kept segment becomes `{ id: 'ci:<job>', command, from: '.github/workflows/<file>#jobs.<job>' }`. A second command in the same job gets `ci:<job>#2`, and so on.

`normalizeCommand` trims, collapses whitespace runs to one space, and rewrites `<pm> test` to `<pm> run test`.

### 1.5 Evaluation

All of this is in `evaluateReadiness`.

**Gated set `G`.** Start with every command of every trusted executable. Split each on `&&` and `;` and normalize. For each element of the form `<pm> run <s>` where `scripts[s]` exists, add the normalized segments of `scripts[s]`. Repeat to a depth of 3.

**A detected command is gated** when it is in `G`, or it has the form `<pm> run <s>` and every normalized segment of `scripts[s]` is in `G`, or its `id` is `typecheck` (or its script body starts with `tsc` or `vue-tsc`) and the built-in `tsc` or `vue-tsc` has no skip. `ungated` is the rest, in detection order.

**Vacuous.**

- Each built-in with a `skip` → `{ id: tool, kind: skip.kind, reason: skip.reason }`.
- Each trusted `check` executable with `parser` absent or `'exit-code'` and `ratchetMode` of `'diff-lines'` or `'diff-files'` → `{ id, kind: 'misconfigured', reason: 'exit-code findings carry no file or line, so this check cannot block a diff. Remove ratchetMode.' }`. The `exit-code` parser reports at file `.` line 1 (`src/core/finding-parsers.ts:266`), which is never inside a diff.

**Effective.** Built-in tools without a skip, then trusted check ids that are not vacuous, then `test:<mode>` for each trusted test mode.

**Level.**

```
gated    = some executable has trusted === true && layer !== 'core'
governed = gated && some pack has layer in {org, team, product} && lockedRules > 0
level    = !gated ? 'bare' : governed ? 'governed' : 'bootstrapped'
```

A pack that only adds guards leaves the level at `bare`: the fan-out rule in the router depends on checks, not guards.

**Gaps**, in this order. `next` is `gaps[0]?.fix`.

| Order | Id | Emitted when | `why` | `fix` |
| --- | --- | --- | --- | --- |
| 1 | `checks-untrusted` | Any executable has `trusted === false`. One gap per distinct `fix`. | `<n> commands from <packId> are blocked until their source is trusted` | That executable's `fix` |
| 2 | `no-project-checks` | `level === 'bare'` and no untrusted executable exists | `no Policy Pack defines a check or test for this repository` | `SETUP_NEXT_STEP` |
| 3 | `unscoped-project-pack` | A pack has `layer === 'project'` and `hasMatch === false`. One per pack. | `project pack <id> has no match and applies to every repository` | `Add match.repos to <id>, then run: svega pack sync --force` |
| 4 | `vacuous-check` | One per vacuous entry of kind `no-input` or `misconfigured`. `disabled` is the user's choice and emits nothing. | `<id>: <reason>` | `no-input` on `tsc`: `Add a tsconfig.json, or gate the typecheck command in a Policy Pack`. `misconfigured`: `Remove ratchetMode from check <id>, then run: svega pack sync --force` |
| 5 | `ungated-commands` | `level !== 'bare'` and `ungated` is not empty | `<n> repository commands are not in the gate: <first three commands>` | `SETUP_NEXT_STEP` |

PR 4 changes `SETUP_NEXT_STEP` to `svega pack bootstrap`. Nothing else in this module changes then.

### 1.6 Sample (`svega context --json`, pack-less Node repository with no `tsconfig.json`)

```json
"readiness": {
  "level": "bare",
  "gate": {
    "effective": ["policy", "suppression"],
    "vacuous": [{ "id": "tsc", "kind": "no-input", "reason": "no tsconfig.json or jsconfig.json at the repository or workspace roots, 0 files checked" }],
    "ungated": [
      { "id": "lint", "command": "npm run lint", "from": "package.json#scripts.lint" },
      { "id": "test", "command": "npm run test", "from": "package.json#scripts.test" },
      { "id": "ci:build", "command": "npx playwright test", "from": ".github/workflows/ci.yml#jobs.build" }
    ]
  },
  "gaps": [
    { "id": "no-project-checks", "why": "no Policy Pack defines a check or test for this repository", "fix": "/svega set up" },
    { "id": "vacuous-check", "why": "tsc: no tsconfig.json or jsconfig.json at the repository or workspace roots, 0 files checked", "fix": "Add a tsconfig.json, or gate the typecheck command in a Policy Pack" }
  ],
  "next": "/svega set up"
}
```

## 2. Honest check: `SKIP`

### 2.1 Types (`src/types.ts`)

```ts
export interface RawCheckOutput {
  readonly tool: GateTool;
  readonly mode: RatchetMode;
  readonly durationMs: number;
  readonly findings: readonly GateFinding[];
  readonly command: string;
  readonly error?: string;
  readonly skip?: CheckSkip;
}

export interface RatchetedCheckResult {
  readonly tool: GateTool;
  readonly mode: RatchetMode;
  readonly status: 'pass' | 'fail' | 'error' | 'skip';
  readonly durationMs: number;
  readonly blocking: readonly GateFinding[];
  readonly suppressedBaselineCount: number;
  readonly command: string;
  readonly error?: string;
  readonly skip?: CheckSkip;
}
```

`GateReport.status` stays `'pass' | 'fail' | 'error'`. A skip is coverage information about one check. It is never a gate outcome.

Invariant: a runner sets `skip` only together with `findings: []` and no `error`.

### 2.2 Ratchet (`src/core/ratchet.ts`)

`applyRatchet`, one changed expression and one passthrough:

```ts
status: error !== undefined ? 'error' : blocking.length > 0 ? 'fail' : output.skip !== undefined ? 'skip' : 'pass',
...(output.skip === undefined ? {} : { skip: output.skip }),
```

`buildGateReport` is unchanged. It derives the report status from `error` and `fail` only, so a skipped check contributes exactly what a passing check contributed before.

Why nothing else moves:

- **Exit code.** `check` returns `report.status === 'pass' ? 0 : 1`. Report status is unchanged.
- **Baseline.** Snapshots are built from `findings`. A skipped check has none, as before.
- **Audit log.** `appendGateLog` validates the top-level status only (`src/core/audit-log.ts:38`).
- **Mission gate.** It records one row per command (`check`, `test`, ...) from `report.status`. It does not read per-check status.

### 2.3 Runners

New `src/core/typecheck-config.ts` (layer 2). `workspaceDirectories` moves here unchanged from `src/runners/ts-js.ts:47`, and the config lookup at `ts-js.ts:150-156` becomes:

```ts
export function workspaceDirectories(root: string, patterns: readonly string[]): string[];
export function typecheckConfigNames(vue: boolean): readonly string[];
export function typecheckConfigPaths(root: string, workspaces: readonly string[], vue: boolean): readonly string[];
```

`typecheckProjects` in the runner seeds its `configurations` set from `typecheckConfigPaths`. The runner and the readiness probe therefore cannot disagree about whether a config exists.

`src/runners/ts-js.ts`:

- `runTsJsTypecheck`: where `typecheckProjects(...)` returns `[]`, add `skip: { kind: 'no-input', reason }` to the returned output, with the reason from section 1.3. A config that exists but includes zero files already produces a `TS18003` finding and is not a skip.
- `runTsJsPolicyAudit`: on the `preset === 'off'` early return, add `skip: { kind: 'disabled', reason: 'policy preset is off' }`.

No other runner except the `generic` stack `js-syntax` check (Addendum §11.1) sets `skip`. Custom checks and the suppression audit never skip. Follow-up outside PR 3: a changed `.ts` file that no `tsconfig` project includes still passes silently.

### 2.4 Report text (`src/core/report.ts`)

```ts
export function formatGateReportText(report: GateReport, readiness?: ReadinessReport): string;
```

Without the second argument the output is byte-identical to today, except that a skipped check prints its own line form. `gateVerifier` in `cli.ts` keeps the one-argument call, so mission summaries change only in the skip line.

Rules:

1. Header: today's text, plus ` — gate <LEVEL> (<reason>)` when readiness is given. Reason: `bare` → `gaps[0].why`; otherwise `<n> effective checks`.
2. Check line, skipped: `  <tool> SKIP — <skip.reason>`. Every other status: unchanged.
3. After the check lines, when `readiness.gate.ungated` is not empty: `  Not gated: <commands, comma separated, at most 5, then "and <n> more">`.
4. Last line, when `readiness.next` exists and (`level === 'bare'` or the first gap is `checks-untrusted`): `  Next: <next>`.

Pack-less Node repository, clean diff, exit 0:

```
[svega] node-ts PASS (412 ms) — gate BARE (no Policy Pack defines a check or test for this repository)
  Worktree /work/acme-api
  Base 4f2c1d9
  tsc SKIP — no tsconfig.json or jsconfig.json at the repository or workspace roots, 0 files checked
  policy PASS (38 ms, 0 suppressed)
  suppression PASS (4 ms, 0 suppressed)
  Not gated: npm run lint, npm run test, npx playwright test
  Next: /svega set up
```

Bootstrapped repository:

```
[svega] node-ts PASS (9120 ms) — gate BOOTSTRAPPED (6 effective checks)
  Worktree /work/acme-api
  Base 4f2c1d9
  tsc PASS (2210 ms, 0 suppressed)
  policy PASS (41 ms, 0 suppressed)
  custom PASS (3180 ms, 0 suppressed)
  custom PASS (1960 ms, 0 suppressed)
  suppression PASS (5 ms, 0 suppressed)
```

### 2.5 CLI (`src/cli.ts`)

- `check()`: after the gate runs, call `readinessFor(args, repo, resolved, preset)` and print `{ tool: 'svega', ...report, readiness }` with `formatGateReportText(report, readiness)`. Exit code expression unchanged.
- `context()`: add `readiness` to the result object.
- `readinessFor` is one helper used by `check`, `context`, `status`, and `trust status`. It maps the resolved policy to `ReadinessExecutable` and `ReadinessPack` rows and calls `inspectReadiness`. `--preset` on `check` is passed through, so `check --preset off` reports the policy skip.

## 3. `doctor`, `init`, `execution.spawn`

### 3.1 `doctor` (`src/core/doctor.ts`, `packs` check)

Outside a Git worktree: unchanged.

Inside a worktree, after the existing per-registration validation:

1. An invalid registration → `error`, as today.
2. Build the match context with the new `repoIdentity` helper (section 5.1) and the stack `doctor` already detects. `applied` = valid registrations whose manifest satisfies `matchesPack`.
3. `applied` is empty and the repository overlay (`.svega.json`, already loaded as `overlay`) defines no `checks`, `tests`, or `packs` → `warn`: `<n> registered policy packs, none applies to this repository. In your agent, run: /svega set up`.
4. Otherwise → `ok`: `<valid> of <n> registered policy packs valid, <applied> apply to this repository`.

`details` keeps today's array and each entry gains `applies: boolean`. A `warn` does not change the exit code of `doctor` or `init`.

### 3.2 `init` (`src/cli.ts`)

Append one line to the non-dry-run text and one key `next: string` to its JSON. `<names>` is the detected harness ids joined with ` or `.

| Situation | Line |
| --- | --- |
| Harness detected, inside a repository | `Next: open this repository in <names> and type /svega` |
| Harness detected, outside a repository | `Next: open a repository in <names> and type /svega` |
| No harness detected | `Next: install an agent harness (<ALL_HARNESSES, comma separated>), then run svega init again` |

The router sends a bare repository to setup, so the line never needs a second variant for readiness. `init --dry-run` prints no `Next:` line.

### 3.3 `execution.spawn` (`src/adapters/orchestrators.ts`)

```ts
export interface ExecutionRoute {
  // existing fields unchanged
  readonly spawn: string;
}

export function executionSpawn(route: Omit<ExecutionRoute, 'spawn'>, cacheRoot: string): string;
```

`resolveExecutionRoute` builds the route as today and adds `spawn: executionSpawn(route, resolveCacheRoot(env))`. `resolveCacheRoot` is in `src/core/cache.ts`, an import the adapter layer is allowed.

| Route | `spawn` |
| --- | --- |
| `orchestrator-native` with `companionSkill` | `Read <companionSkill.path>. Start one worker per item with the orchestrator's worker command. The orchestrator creates and owns each worktree. Do not start an agent CLI from a shell in this session.` |
| `orchestrator-native` without it | `Start one worker per item through <orchestrator>. It creates and owns each worktree. Do not start an agent CLI from a shell in this session.` |
| `harness-native` | `Create one worktree per item: git worktree add -b <branch> "<cacheRoot>/worktrees/items/<id>" <base>. Start one subagent per item with this host's subagent tool and that path as its working directory. Without a subagent tool, build in that worktree yourself and report the item as unverified.` |

`<branch>`, `<id>`, and `<base>` are literal placeholders for the agent to fill. `<cacheRoot>` and the companion path are resolved values. The string is an instruction to an agent, never parsed by code.

## 4. Help, `status`, and bare `svega`

### 4.1 Command table

Each entry of `commands` in `cli.ts` gains two required fields and one optional:

```ts
interface CommandDefinition {
  readonly usage: string;
  readonly options: ParseArgsOptionsConfig;
  readonly summary: string;
  readonly group: 'start' | 'gate' | 'work' | 'automation' | 'plumbing';
  readonly primary?: true;
}
```

The table is declared `satisfies Record<string, CommandDefinition>`. Help is rendered from the table, so a command without a summary does not compile. Two commands are added: `status` and `help`.

### 4.2 `svega --help`, `svega -h`, `svega help`

Exact output:

```
Vega: a deterministic gate and verified landing for agent-written code.

Usage: svega <command> [options]

Start
  init      Install guards and skills into your agent harnesses
  status    Show this repository's gate, open work, and next step
  doctor    Diagnose the installation and this repository

Gate
  check     Run the gate on the current diff
  pack      Create, register, and inspect Policy Packs
  trust     Approve the commands the gate may run

Work
  fleet     Track parallel work from reproduction to merge

In an agent, type /svega and say what you want built or fixed.
Run "svega help --all" for every command, "svega <command> --help" for options.
```

The seven primary verbs are `init`, `status`, `doctor`, `check`, `pack`, `trust`, `fleet`. PR 5 replaces `fleet` with `work` in this list and moves `fleet` to `help --all`.

### 4.3 `svega help --all`

Same header and usage line, then every command by group with its summary, then the same last line. Groups and order:

| Group heading | Commands |
| --- | --- |
| Start | `init`, `status`, `doctor`, `context`, `config`, `install`, `help` |
| Gate | `check`, `test`, `verify`, `contract`, `formal`, `baseline`, `pack`, `trust`, `scope`, `extend` |
| Work | `fleet`, `verdict`, `land`, `mission`, `evolve`, `digest`, `log` |
| Automation | `agents`, `route`, `run`, `batch`, `scout`, `schedule`, `nightly-audit`, `nightly-fix`, `ticket-harvester`, `impact-scout`, `orchestrators` |
| Plumbing | `hook` |

Summaries for the non-primary commands:

| Command | Summary |
| --- | --- |
| `context` | Print everything an agent needs to know about this repository as JSON |
| `config` | Show or change user settings |
| `install` | Install or remove guards and skills for chosen harnesses |
| `help` | Show commands |
| `test` | Run a test mode the policy defines |
| `verify` | Run the policy's browser verification |
| `contract` | Check API clients against the server contract |
| `formal` | Run formal models |
| `baseline` | Show or record the baseline of existing findings |
| `scope` | Choose which organizations and folders Vega acts in |
| `extend` | Register repository skills, workflows, and conventions |
| `verdict` | Record and check independent verdicts |
| `land` | Decide whether a verified PR may merge, and merge it |
| `mission` | Run a headless build, gate, and verify loop |
| `evolve` | Turn repeated mistakes into enforced rules |
| `digest` | Summarize outcomes since a date |
| `log` | Show recent gate runs |
| `agents` | Choose which agent takes which role |
| `route` | Show which agent a job would go to |
| `run` | Dispatch one prompt to an agent CLI, headless |
| `batch` | Dispatch a manifest of prompts, headless |
| `scout` | Find candidate work |
| `schedule` | Emit a scheduler entry for a nightly mode |
| `nightly-audit` | Run the full gate and report |
| `nightly-fix` | Fix what the nightly audit found |
| `ticket-harvester` | Find candidate work in tickets |
| `impact-scout` | Find candidate work ranked by impact |
| `orchestrators` | List detected orchestrators |
| `hook` | Harness hook entry point |

`svega help <command>` prints what `svega <command> --help` prints. `--json` with any help form prints `{ primary: string[], commands: { name, group, summary, usage }[] }`. `Unknown command: <x>` gains the suffix `. Run: svega help --all`.

### 4.4 `svega status` and bare `svega`

`runCli`, for `command === undefined`: inside a Git worktree (`gitWorktreeRoot(cwd)` is defined) run `status`; outside print the 4.2 help. `--help` and `-h` always print help.

`status` is read-only and runs no check. It resolves the policy the way `context` does, calls `readinessFor`, and loads the fleet store `svega fleet list` reads. Open items are those whose stage is not `merged`, `stopped`, or `failed`.

```
Vega · acme/api (node-ts)
  Gate   BOOTSTRAPPED, 6 effective checks
  Not gated: npm run format:check
  Open   2 items: fix-login (verify, PR 41), add-export (build)
  Next   svega fleet ketchup
```

Rules:

1. `Gate` line: `<LEVEL>, <n> effective checks`. For `bare`: `BARE, <gaps[0].why>`.
2. One `Skipped <id>: <reason>` line per vacuous check of kind `no-input` or `misconfigured`.
3. `Not gated:` line as in section 2.4, omitted when empty.
4. `Open` line: `none`, or the count and up to five items as `<id> (<stage>[, PR <n>])`.
5. `Next`, first match wins: level `bare` or first gap `checks-untrusted` → `readiness.next`; open items exist → `svega fleet ketchup`; a gap exists → `gaps[0].fix`; otherwise → `In your agent: /svega <what you want built or fixed>`.

JSON: `{ repo: { name, org?, stack, root }, readiness, open: { id, title, stage, pr? }[], next }`. Exit code 0. A policy that cannot be resolved fails the way every command fails today, `svega: <message>` and exit 1, and after section 5 that message carries its own fix.

## 5. Authoring traps

### 5.1 `pack init --scope project` must name its repository

New helper in `src/core/project-config.ts`, used by `repository()` in `cli.ts`, by `doctor`, and by `pack init`:

```ts
export function repoIdentity(input: {
  readonly root: string;
  readonly remoteUrl?: string;
  readonly packageName?: string;
}): { readonly org?: string; readonly repoName: string };
```

It returns `parseGitRemoteOrgRepo(remoteUrl)` when that parses, otherwise `{ repoName: packageName ?? basename(root) }`. This is the expression `repository()` computes inline today.

`pack init` gains `--match-repo <pattern>` (repeatable; add `'match-repo': repeated` to the `pack` options and to its usage string). For `--scope project`:

1. `--match-repo` given → `match: { repos: [...values] }`.
2. Otherwise, inside a Git worktree → `repoIdentity`. With an org: `match: { repos: ['<org>/<repoName>'] }`. Without: `match: { repos: ['<repoName>'] }` and a second output line: `Matched by repository name "<repoName>" because no origin remote was found. A repository with the same name also matches.`
3. Otherwise → error: `A project pack must name its repository. Pass --match-repo <org>/<repo>, or run this inside the repository.`

For every other scope, `--match-repo` is written when given and nothing is inferred.

`scaffoldPolicyPack` (`src/core/policy-pack.ts`) accepts `match` in its options and throws the error above when `scope === 'project'` and `match` has no non-empty selector. `validatePolicyPack` is **not** tightened: registered project packs without `match` exist in the field and in tests (`src/inverted-pyramid.test.ts:65`), and they keep loading. Readiness reports them as `unscoped-project-pack`.

Text output becomes `Created <path>` plus `Applies to: <repos, comma separated>` for a project pack.

### 5.2 One default pack directory

`src/cli.ts:590`: `join(args.configDir, 'policy', id)` → `join(args.configDir, 'packs', id)`. The default is now `~/.config/svega/packs/<id>/svega-pack.json`, next to `packs.json`, and the same path the setup playbook passes with `--out`.

No migration: registrations store the absolute source path, so packs created under `policy/` keep resolving.

### 5.3 Trust and pin errors name their fix

`src/cli.ts`: `isExecutableOriginTrusted` becomes a wrapper over a function that also says how to fix the block. The decision order is today's, line for line.

```ts
type OriginTrust =
  | { readonly trusted: true }
  | { readonly trusted: false; readonly fix: string };

function executableOriginTrust(origin: PackOrigin, repo: Repository, resolved: PolicyResolution, sourceRoot = repo.root): OriginTrust;
```

| Today's `false` branch | `fix` |
| --- | --- |
| `repo:overlay` and the repository is not trusted | `svega trust approve` |
| `origin.source` undefined, or no matching registration | `svega doctor` |
| Registration has no `sha256` | `svega pack sync` |
| No candidate source is in `trustedSources` | `svega trust add-source <q>`, where `<q>` is the single-quoted `parsed.path` for a file source and `origin.source` otherwise |
| In-repo pack, or a file pack inside the repository, and the repository is not trusted | `svega trust approve` |

Messages. Each keeps its current first sentence, so every existing regular expression still matches, and gains ` Run: <fix>`:

| Site | New message |
| --- | --- |
| `cli.ts:833`, blocked custom check | `Custom check <id> requires trust approval for <packId or .svega.json>. Run: <fix>` |
| `cli.ts:1652`, verify settings | `Policy verification settings require trust approval for <packId>. Run: <fix>` |
| `runners/generic.ts:11`, test modes and generic checks | `Repository-defined commands require approval. Run: <fix>`. `<fix>` arrives through a new optional `trustFix?: string` beside `trustStatus` in the runner options and defaults to `svega trust approve`. `cli.ts:1599` passes it. |
| `core/pack-sources.ts:347`, pin mismatch | `SHA-256 mismatch for pack <id>: expected <a>, got <b>. The pack changed after it was pinned. Review the diff, then run: svega pack sync --force` |
| `cli.ts:518` and `doctor.ts:177`, missing pin | Same words with `Run: svega pack sync` in place of `Run svega pack sync.` |

`pack sync --force` re-pins every registered pack. That is today's behavior and the message does not hide it: the `pack sync --help` usage line gains `(--force re-pins every registered pack)`.

`core/pack-sources.ts:739` (`Cached pack SHA-256 mismatch`) is a corrupted cache entry, not a changed pack. Give it ` Run: svega pack sync` only after confirming in the implementation that a plain sync refetches it. If it does not, leave the message alone.

### 5.4 `trust status` no longer contradicts `check`

Today it prints `Repository trust — not-needed` while `check` reports `requires trust approval`, because the first is about `.svega.json` and the second about a pack source.

`trust status` keeps its first line and every existing JSON key. It adds, from `readinessFor`:

```
Repository trust — not-needed (/work/acme-api)
Pack trust — 1 pack blocked
  acme-api: 3 commands blocked. Run: svega trust add-source '<home>/.config/svega/packs/acme-api'
```

- No blocked executable → `Pack trust — <n> applied packs trusted`, or no second line when no applied pack defines an executable.
- JSON adds `packs: { id: string; blocked: { kind, id }[]; fix: string }[]`, empty when nothing is blocked.
- Policy resolution throws → `Pack trust — unavailable: <message>` and `packs: []`. Exit code stays 0.

`approve`, `revoke`, `add-source`, and `remove-source` print the same two-part result, so the effect of `add-source` is visible in its own output.

## 6. Mission prompts and the verifier

### 6.1 `src/runners/mission.ts`

`PrepareMissionOptions` gains `readonly skillRoot?: string`. The library default for `requireDistinctVerifier` is unchanged.

`builderPrompt`, new lines in bold positions, all others unchanged and in today's order:

1. **When `skillRoot` is set:** `` `Read ${join(skillRoot, 'worker.md')} before anything else. You are the builder.` ``
2. `Implement job <id> in <worktreePath>.` and the lines through `Keep edits inside this worktree...`
3. **Replaces the pstack line:**
   - enabled with `pstackState.skillPath`: `` `pstack is enabled. Read ${skillPath} and follow it for how to work.` ``
   - enabled without a path: today's sentence
   - disabled with `skillRoot`: `` `pstack is disabled. Read ${join(skillRoot, 'discipline.md')} and follow it for how to work.` ``
   - disabled without `skillRoot`: today's sentence

`verifierPrompt`:

1. **When `skillRoot` is set:** `` `Read ${join(skillRoot, 'worker.md')} before anything else. You are the verifier.` ``
2. `Independently review job <id> in <worktreePath>.`, task, focus.
3. **Replaces** `Inspect the diff and mission gate evidence...`: `Inspect the diff and the mission gate evidence. Keep the worktree read-only. Exercise the change through its real entry point: run the command a user or caller runs, not only the unit tests. Flag unmet blocking criteria and unintended changes.`
4. Procedure guidance, skills, conventions, criteria, and the `Cite concrete evidence...` line, unchanged.
5. **Replaces** the last line: `Return a JSON object with verdict ("approve" or "reject"), summary, and an array of blockingReasons. In the summary, give for each behavior you exercised: command, expected, observed. If the change has no runnable entry point, say so and name the evidence you used.`

`parseReview` is unchanged. The command / expected / observed rule is a prompt contract in PR 3. Enforcing it as structure belongs to `svega work verdict` in PR 5.

`selectMissionVerifier`: logic unchanged. Its error becomes `Mission preparation requires an independent verifier distinct from the builder. Add a second agent target (svega agents list), or pass --allow-same-verifier.` The first sentence is today's text.

### 6.2 `src/cli.ts`

- Pass `skillRoot: join(svegaRoot, 'skills', 'svega')` to `prepareMission` when `worker.md` exists there. The check keeps a source checkout without PR 2 working.
- `cli.ts:1550`: `requireDistinctVerifier: args.flag('require-distinct-verifier')` → `requireDistinctVerifier: !args.flag('allow-same-verifier')`.
- `mission` options gain `'allow-same-verifier': flag`. `'require-distinct-verifier'` stays in the table and is ignored.
- Usage string: `[--allow-same-verifier]` is added. The text `--require-distinct-verifier (default, accepted for compatibility)` stays, so `mission --help` still contains the old flag name.

**Behavior change to announce.** A user with one agent target who runs `svega mission prepare` or `svega mission run` now gets the error above where they previously got a same-agent verifier. `--allow-same-verifier` restores the old preparation exactly. The rule in `finalizeMissionJob` that an approval needs a verifier distinct from the owner is untouched.

## 7. File-by-file change list

| File | Change |
| --- | --- |
| `src/types.ts` | Add `ReadinessLevel`, `CheckSkip`, `VacuousCheck`, `UngatedCommand`, `ReadinessGapId`, `ReadinessGap`, `ReadinessReport`. Add `skip?` to `RawCheckOutput` and `RatchetedCheckResult`. Add `'skip'` to `RatchetedCheckResult.status`. |
| `src/core/readiness.ts` | New. Section 1. |
| `src/core/readiness.test.ts` | New. Table tests for `evaluateReadiness`, `scanWorkflowCommands`, `normalizeCommand`; temp-directory tests for `collectReadinessFacts`. |
| `src/core/typecheck-config.ts` | New. `workspaceDirectories` (moved), `typecheckConfigNames`, `typecheckConfigPaths`. |
| `src/core/ratchet.ts` | `applyRatchet` skip status and passthrough. |
| `src/core/report.ts` | Optional `readiness` argument, `SKIP` line, `Not gated:` and `Next:` lines. |
| `src/core/project-config.ts` | Add `repoIdentity`. |
| `src/core/policy-pack.ts` | `scaffoldPolicyPack` accepts `match` and refuses a project pack without one. |
| `src/core/pack-sources.ts` | Pin-mismatch message. |
| `src/core/doctor.ts` | `packs` check: `applies`, the `warn` case, the pin message. |
| `src/runners/ts-js.ts` | Import from `core/typecheck-config.js`. Set `skip` in two early returns. |
| `src/runners/generic.ts` | `trustFix?` option in the trust-required message. |
| `src/runners/mission.ts` | `skillRoot?`, both prompts, the verifier error text. |
| `src/adapters/orchestrators.ts` | `ExecutionRoute.spawn`, `executionSpawn`. |
| `src/cli.ts` | `CommandDefinition` fields on all 34 entries; `status` and `help` commands; grouped help; bare `svega`; `readinessFor`; `check` and `context` output; `executableOriginTrust` and three messages; `pack init` (`--match-repo`, default directory, `repoIdentity`); `trust` output; `init` next line; mission `skillRoot`, `--allow-same-verifier`. |
| `skills/svega/SKILL.md`, `playbooks/*.md`, `references/cli.md` | The simplifications listed in spec 01 section 5 under PR 3. Optional in this PR. |
| `README.md`, `README.ja.md`, `CHANGELOG.md` | Readiness levels, `SKIP`, the new default pack directory, the mission default. |

Layer check: `readiness.ts` and `typecheck-config.ts` import only `types.ts`, `core/*`, and `node:*`. `runners/ts-js.ts` gains a `core` import, which is allowed. `adapters/orchestrators.ts` gains a `core` import, which is allowed. No file gains an import that points up a layer. No comment, `any`, non-null assertion, suppression, or `console.*` is needed for any change above.

Zero-touch check: nothing in PR 3 writes. `readiness`, `status`, and the workflow scan only read. `pack init` writes under the config directory, as today.

## 8. Existing tests

No existing assertion needs a different meaning. These are the ones the change touches:

| Test | Effect |
| --- | --- |
| `src/core/foundation.test.ts:419-434` (`formatGateReportText`) | Passes unchanged. One-argument call, no skip in the fixture. |
| `src/adapters/adapters.test.ts:546` onward (`resolveExecutionRoute` deep-equals) | **Update:** add `spawn: executionSpawn(expected, cacheRoot)` to each expected object. Add one test with the three literal strings. |
| `src/cli.test.ts:421` (`context` keys) | Passes. It checks that listed keys exist. |
| `src/cli.test.ts:445-453` (same builder and verifier with `--require-distinct-verifier`) | Passes. The flag is accepted and the default now gives the same error. Its match is on today's first sentence. |
| `src/cli.test.ts:455` (`mission --help` contains `--require-distinct-verifier`) | Passes. The text stays in the usage string. |
| Mission CLI tests at `src/cli.test.ts:458`, `493`, `535`, `554`, `580`, `615`, `659`, `687`, `705`, `722`, `737`, `1041`, `1173` and `src/inverted-pyramid.test.ts:262` | Pass. Each fixture creates two harness directories, so a distinct verifier exists. |
| `src/runners/autonomous-loop.test.ts:132`, `:142` (`/pstack is enabled/`, `/pstack is disabled/`) | Pass. Both phrases remain the start of their lines. |
| `src/runners/autonomous-loop.test.ts:205-220` (library `requireDistinctVerifier`) | Pass. The library default did not move. |
| `src/phase5-mutants.test.ts:100-101`, `src/cli.test.ts` trust matches (`/requires trust approval/`, `/require approval/`) | Pass. First sentences are unchanged. |
| Pin tests (`/SHA-256 mismatch/` in `phase5-mutants`, `cli`, `config-trust`, `policy-pack-guard`) | Pass. The prefix is unchanged. |
| `src/phase5-mutants.test.ts:142` (`tsc` status `pass` for the node-ts fixture) | Passes. The fixture has a `tsconfig.json`. |
| `src/phase5-mutants.test.ts:144-145` (`pack init fixture --scope team` under `~/.config/svega/`) | Passes. Team scope needs no match and `packs/` is still under that directory. |
| `src/core/policy-pack-guard.test.ts:291` (`scaffoldPolicyPack` team scope deep-equal) | Passes. Team scope, no `match` key added. |
| `src/runners/code-runners.test.ts:350-366` (typecheck with no project) | Passes. It compares `tool` and finding files only. Add an assertion on `skip.kind`. |
| Doctor tests (`phase5-mutants:135`, `cli.test:38-53`, `:131`, `:1170`) | Pass. None asserts the `packs` status or the overall status. |

The implementer runs `npm run check` first and treats any failure outside the one **Update** row as a defect in the change, not in the test.

New tests, minimum set:

1. `evaluateReadiness`: the three levels; guard-only pack stays `bare`; gap order; `next` absent with no gaps.
2. Gating closure: a pack that gates `npm run check`, where `check` is `npm run lint && npm run test`, leaves `lint` and `test` out of `ungated`.
3. `scanWorkflowCommands`: single-line `run`, `|` block, `&&` chain, `${{ }}` segment dropped, `npm ci` dropped, two jobs.
4. `exit-code` with `diff-lines` is `misconfigured`. With no `ratchetMode` it is effective.
5. CLI, pack-less fixture without `tsconfig.json`: `check` exits 0; text matches `/tsc SKIP/`, `/gate BARE/`, `/Not gated: .*npm run lint/`, `/Next: \/svega set up/`; JSON `status` is `pass` and the `tsc` entry has `status: 'skip'`.
6. CLI: `pack init p --scope project` inside a repository with an origin remote writes `match.repos`. Outside a repository with no `--match-repo` it exits 1 and the message contains `--match-repo`.
7. CLI: after `pack add` of a pack with a check and no `trust add-source`, `check` output contains `Run: svega trust add-source`, and `trust status` contains `Pack trust — 1 pack blocked`. After running the printed command, `check` runs the pack check.
8. CLI: one harness directory, `mission prepare` exits 1 with `--allow-same-verifier` in the message. With that flag it succeeds.
9. CLI: `mission prepare` output prompts start with `Read ` and their first line ends with `worker.md before anything else. You are the builder.` or `... You are the verifier.`
10. CLI: `svega` outside a repository prints the grouped help. Inside, it prints a line starting `Vega · `. `svega help --all` names every key of `commands`.
11. `doctor` in a repository with zero matching packs reports `packs` as `warn` with `/svega set up` in the message.

## 9. Acceptance checks

1. `npm run check` passes.
2. In a pack-less Node repository with no `tsconfig.json`, `svega check` exits 0 and its output contains no line matching `/^\s+tsc PASS/`.
3. In that repository, `svega check --json | jq -r .readiness.level` prints `bare`, and `.status` prints `pass`.
4. In a repository with a trusted project pack that gates the repository's lint and test scripts, `svega check` prints `gate BOOTSTRAPPED`, no `Not gated:` line naming those scripts, and no `Next:` line.
5. `svega context --json | jq '.readiness.next, .execution.spawn'` prints two non-empty strings in a bare repository.
6. Every error string that blocks an executable ends with `Run: ` followed by a command that exists: for each of the five rows in section 5.3, running the printed command and then repeating the original command removes that error.
7. `svega pack init x --scope project` run in repository A, followed by `svega pack add` and `svega trust add-source`, leaves `svega pack explain` in an unrelated repository B without pack `x`.
8. `svega pack init x --scope team` with no `--out` creates `~/.config/svega/packs/x/svega-pack.json`.
9. `svega --help | grep -cE '^  [a-z]'` prints `7`. `svega help --all` prints one line for each of the 36 commands.
10. `svega mission prepare --prompt x --json` with two targets: `jobs[0].builderPrompt` and `jobs[0].verifierPrompt` both begin `Read `, and the verifier prompt contains `command, expected, observed`.
11. `git status --porcelain` in the target repository is empty after each of: `svega`, `svega status`, `svega check`, `svega context`, `svega doctor`, `svega trust status`.
12. `npx depcruise` under `scripts/self-gate.mjs` reports no violation for `src/core/readiness.ts` and `src/core/typecheck-config.ts`.

## 10. Risks and open points

- **Single-agent missions break by default.** Intended, announced in the changelog, one flag to undo. It is the only behavior in PR 3 that turns a working invocation into an error.
- **The workflow scan is a heuristic.** It reads `run:` lines without a YAML parser and ignores reusable workflows, composite actions, and matrix expressions. It can miss commands. It is built not to invent them: only allow-listed command shapes are kept. `Not gated:` is advice, and no exit code depends on it.
- **`Not gated:` can nag.** A script that is transitively gated more than three levels deep, or through a wrapper script file, is listed as ungated. The fix for a user is to gate the named command. If field reports show noise, add a `readiness.ignore` list to the pack manifest in a later PR.
- **`effective` omits `depcruise`.** The static probe does not know whether its configuration exists. The per-check lines in `check` remain complete.
- **`governed` depends on how locked rules are counted.** The implementer must count from the same manifest collections `mergePolicyPacks` uses for `lockedRuleIds`, or the level and the merged policy can disagree. Cover it with one test that uses a real merged policy.
- **Bare `svega` changes meaning inside a repository.** Scripts that parse the old comma-separated list break. No test or document in the repository does. `svega --help` is the stable way to get help.
- **Not verified here.** This specification was written from the source at `fc3356a`. No code in it has been compiled or run. Line numbers are from that commit.

## 11. Addendum — Field-verified ergonomics folded into PR 3

The following four small, high-leverage improvements were verified directly against the v0.1.0 source and are included in PR 3:

1. **Built-in JS syntax check for `generic` stack (`src/runners/ts-js.ts` + `src/core/readiness.ts`).** Vanilla JavaScript repositories without `tsconfig.json` or a `typescript` dependency resolve to `stack: 'generic'` and previously ran only suppression auditing. For `stack === 'generic'`, `svega check` runs `node --check` (pure syntax parsing; never executes repository code) on changed `.js`, `.mjs`, and `.cjs` files inside the worktree. When no JS files changed, the check reports `status: 'skip'` with `kind: 'no-input'`.
2. **UI-change visual verification advisory (`src/core/report.ts` + `src/cli.ts`).** When `changedFiles` includes UI files (`.css`, `.scss`, `.sass`, `.less`, `.html`, `.htm`, `.tsx`, `.jsx`, `.vue`, `.svelte`), `svega check` appends one non-blocking advisory line (`Advisory: UI files changed (<up to 3 files>); run svega verify to capture visual evidence`) and includes `advisories: readonly string[]` in JSON output. Exit code is unchanged.
3. **Accurate custom `verify.command` report header (`src/runners/verify.ts`).** `verify.ts` already supports custom `verify.command` without `playwright.config` and exports `SVEGA_ARTIFACT_DIR` and `SVEGA_EVIDENCE_DIR`. `formatVerifyReportText` replaces the hardcoded `'Playwright '` prefix with `'Verify '` when running a custom command (no `configPath`).
4. **Explicit `svega pack add --trust` opt-in (`src/cli.ts`).** Preserving Repository Trust for untrusted sources by default, `svega pack add <source> --trust` allows a user who explicitly registers their own local or reviewed pack to add its source to `trustedSources` in the same locked operation instead of hitting a follow-up trust block.
