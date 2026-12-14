# Spec 04 — Unified `svega work` state machine (PR 5)

Status: implementation-ready. Target: `@sendatz/vega` 0.2.0. Baseline: v0.1.0 source tree.

## 1. Problem and outcome

v0.1.0 tracks one piece of work across four separate surfaces: `fleet` (stage and owner), `mission` (worktree and gate), `verdict` (independent verification), and `land` (merge). The stage is a flag the agent sets, and repro evidence is a string the agent types. Nothing stops a stage being claimed without the work behind it.

`svega work` replaces that with one item per piece of work and one rule: **a stage is reached only by the command that produces its proof, or by observing Git and the pull request.** No command accepts a stage as an argument.

```
framed ──► repro-verified ──► building ──► gated ──► verified ──► merged
   └────────────(change)────────┘  ▲          │          │
                                   └──────────┴──────────┘   any open stage ──► stopped
```

## 2. Depends on

| From | Contract |
| --- | --- |
| Wave 1 | `skills/svega/worker.md` exists in the installed package; kickoff prompts start with `Read <svegaRoot>/skills/svega/worker.md before anything else.` |
| Wave 1 | Check status `skip`; `ReadinessReport.gate.vacuous` |
| Wave 1 | Grouped `--help` with primary verbs and `svega help --all` |
| Spec 03 | Optional: `verify.surfaces` is quoted in the verifier kickoff when present |
| Spec 05 | The landing guard reads `work.json` to name `svega work land <id>` |

## 3. Domain model (`src/types.ts`)

Illegal states are unrepresentable: each stage's type requires the proofs that stage implies.

```ts
export type WorkKind = 'bug' | 'change';
export type WorkStage = 'framed' | 'repro-verified' | 'building' | 'gated' | 'verified' | 'merged' | 'stopped';
export type OpenWorkStage = Exclude<WorkStage, 'merged' | 'stopped'>;

export interface WorkBinding {
  readonly ownership: 'vega' | 'external';
  readonly worktreeRoot: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly baseSha: string;
}

export interface ReproProof {
  readonly command: readonly string[];
  readonly exitCode: number;
  readonly stdoutDigest: string;
  readonly stderrDigest: string;
  readonly baseSha: string;
  readonly expectation: 'fail' | 'pass';
  readonly isolated: boolean;
  readonly durationMs: number;
  readonly ranAt: string;
}

export interface GateProof {
  readonly headSha: string;
  readonly treeSha: string;
  readonly baseSha: string;
  readonly policyHash: string;
  readonly summary: string;
  readonly checks: readonly { readonly tool: string; readonly status: 'pass' | 'skip' }[];
  readonly testMode?: string;
  readonly reproRerun?: { readonly exitCode: 0; readonly stdoutDigest: string; readonly stderrDigest: string };
  readonly ranAt: string;
}

export interface GateFailure {
  readonly headSha: string;
  readonly failing: readonly string[];
  readonly ranAt: string;
}

export interface WorkVerdictRef {
  readonly prRef: string;
  readonly verifierId: string;
  readonly decision: 'pass' | 'pass-notes';
  readonly headSha: string;
  readonly patchId: string;
  readonly recordedAt: string;
}

export interface WorkLanding {
  readonly prNumber: number;
  readonly mode: 'full' | 'stack';
  readonly mergeCommitSha?: string;
  readonly mergedAt: string;
}

export interface WorkEvent {
  readonly at: string;
  readonly from: WorkStage | 'none';
  readonly to: WorkStage;
  readonly cause: 'add' | 'repro' | 'gate' | 'verdict' | 'land' | 'stop' | 'observed';
  readonly note?: string;
}

interface WorkCore {
  readonly id: string;
  readonly title: string;
  readonly contract?: string;
  readonly ownerId: string;
  readonly model?: string;
  readonly binding: WorkBinding;
  readonly pr?: number;
  readonly rebases: number;
  readonly failedVerdicts: number;
  readonly reproAttempts: number;
  readonly activeRun?: { readonly kind: 'repro' | 'gate'; readonly pid: number; readonly token: string; readonly startedAt: string };
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly history: readonly WorkEvent[];
}

type Framed = { readonly kind: 'bug'; readonly repro: ReproProof } | { readonly kind: 'change'; readonly repro?: ReproProof };

export type WorkItem =
  | WorkCore & { readonly stage: 'framed'; readonly kind: WorkKind }
  | WorkCore & { readonly stage: 'repro-verified'; readonly kind: 'bug'; readonly repro: ReproProof }
  | WorkCore & Framed & { readonly stage: 'building'; readonly lastGate?: GateFailure; readonly lastVerdict?: { readonly verifierId: string; readonly summary: string; readonly at: string } }
  | WorkCore & Framed & { readonly stage: 'gated'; readonly gate: GateProof }
  | WorkCore & Framed & { readonly stage: 'verified'; readonly gate: GateProof; readonly verdict: WorkVerdictRef; readonly landingPending?: { readonly status: 'queued' | 'pending-auto-merge'; readonly at: string } }
  | WorkCore & Framed & { readonly stage: 'merged'; readonly gate: GateProof; readonly verdict: WorkVerdictRef; readonly landing: WorkLanding }
  | WorkCore & { readonly stage: 'stopped'; readonly kind: WorkKind; readonly stoppedFrom: OpenWorkStage; readonly stop: { readonly reason: StopTheLineReason; readonly note: string; readonly at: string } };
```

Consequences the compiler enforces:

- A bug cannot be `building`, `gated`, `verified`, or `merged` without a `ReproProof`.
- Nothing is `verified` without a `GateProof` and a verdict reference.
- Nothing is `merged` without all three plus a `WorkLanding`.
- `repro-verified` exists only for bugs. A change goes from `framed` straight to `building`.

IDs are `w<n>`, allocated from a monotonic counter in the store, never reused.

## 4. Transitions

### 4.1 Legal transitions

| From | To | Cause | Proof required |
| --- | --- | --- | --- |
| none | `framed` | `work add` | Binding resolved and validated |
| `framed` (bug) | `repro-verified` | `work repro` | Command ran on `baseSha`; exit satisfies expectation |
| `framed` (change) | `building` | observed | Branch head differs from `baseSha` |
| `repro-verified` | `building` | observed | Branch head differs from `baseSha` |
| `building` | `gated` | `work gate` | Check, test mode, and repro re-run all pass on a clean, committed head |
| `gated` | `building` | observed, or `work gate` failing | Head or tree no longer equals the gated one |
| `gated` | `verified` | `work verdict --pass` or `--pass-notes` | `recordVerdict` succeeded; verifier differs from owner |
| `gated` | `building` | `work verdict --fail` | Verdict recorded as `fail` |
| `verified` | `building` | observed | `checkVerdictValidity` returns invalid for the current head |
| `verified` | `merged` | `work land --merge`, or observed | Pull request state is merged, or head is an ancestor of trunk |
| any open stage | `stopped` | `work stop`, or third failed verdict | Reason from `StopTheLineReason` and a note |

Everything else is illegal. `merged` and `stopped` are terminal; to retry stopped work, add a new item.

### 4.2 Core API (`src/core/work.ts`)

Pure functions. Each returns a new item or throws an `Error` whose message names the item, its stage, and the command that would make the transition legal.

```ts
export function createWork(input: NewWork, id: string, now: string): WorkItem;
export function applyRepro(item: WorkItem, run: ReproRun, allowPass: boolean, now: string): WorkItem;
export function applyGate(item: WorkItem, outcome: GateOutcome, now: string): WorkItem;
export function applyVerdict(item: WorkItem, verdict: WorkVerdictInput, now: string): WorkItem;
export function applyLanding(item: WorkItem, landing: WorkLanding, now: string): WorkItem;
export function markLandingPending(item: WorkItem, status: 'queued' | 'pending-auto-merge', now: string): WorkItem;
export function stopWork(item: WorkItem, reason: StopTheLineReason, note: string, now: string): WorkItem;
export function reconcile(item: WorkItem, seen: WorkObservation, now: string): { readonly item: WorkItem; readonly changes: readonly WorkEvent[] };
export function nextAction(item: WorkItem, seen: WorkObservation, context: NextContext): WorkNext;
export function stuckFindings(item: WorkItem, seen: WorkObservation, now: string): readonly string[];
export function computeWorkMetrics(items: readonly WorkItem[], now: string): WorkMetrics;
```

`WorkObservation` is data the caller collects; core does not collect it:

```ts
export interface WorkObservation {
  readonly worktreeExists: boolean;
  readonly branchHeadSha?: string;
  readonly clean?: boolean;
  readonly headIsAncestorOfTrunk?: boolean;
  readonly verdictValid?: { readonly valid: boolean; readonly carriedByPatchId: boolean; readonly reason: string };
  readonly remote: { readonly available: false; readonly reason: string }
    | { readonly available: true; readonly pr?: { readonly number: number; readonly state: 'open' | 'closed' | 'merged'; readonly headSha: string; readonly ci: 'passing' | 'failing' | 'pending' | 'none'; readonly mergeCommitSha?: string; readonly mergedAt?: string } };
}
```

`reconcile` rules, applied in order until none fires:

1. `framed` change or `repro-verified` with `branchHeadSha !== baseSha` → `building`.
2. `gated` with `branchHeadSha !== gate.headSha` → `building`, note `gate stale`.
3. `verified` with `verdictValid.valid === false` → `building`, note = the validity reason. With `carriedByPatchId === true` the item stays `verified` and `rebases` increases by one.
4. `verified` with a merged pull request → `merged`, landing built from the observation.
5. `verified` with `headIsAncestorOfTrunk === true` and no remote → `merged`, landing without `mergeCommitSha`.
6. Any item with a pull request seen for its branch and no `pr` recorded → `pr` set.

A `framed` bug whose branch already has commits does not advance. `stuckFindings` reports `commits before repro proof`.

### 4.3 Store

- Path: `<resolveRepoStateDir(gitCommonDir)>/work.json`, beside `fleet.json` and `verdicts.json`. Every worktree of one repository shares it. It is never inside a worktree.
- Shape: `{ version: 1, updatedAt, nextSeq, items }`.
- `loadWorkStore(path)` validates every field with runtime guards, mirroring `isFleetStore`. An invalid file throws `Invalid work store: <path>`; it is never silently reset.
- `updateWorkStore(path, mutate)` takes `acquireLock(dirname, 'work')`, retries a held lock for up to 5 seconds, loads, applies `mutate`, writes with `writeJsonAtomic`, and releases.
- Raw outputs live in `<stateDir>/work/<id>/`: `repro-<n>.stdout`, `repro-<n>.stderr`, `gate.json`. Mode `0600`, each stream capped at 1 MiB with a truncation marker. Digests are SHA-256 of the full, uncapped bytes.

Long runs never hold the lock:

1. Lock; check preconditions; set `activeRun` with a random token; save; unlock.
2. Run the command.
3. Lock; reload; require the same token; apply the transition; clear `activeRun`; save; unlock.

A second `repro` or `gate` on the same item fails with `w3 has an active gate run (PID 4242).` An `activeRun` whose PID is not alive is cleared on the next command.

## 5. Commands

Every command prints a final `next:` line built by `nextAction`. All accept `--json`.

### 5.1 `svega work add "<title>" [--bug|--change] [--contract <text>] [--owner <id>] [--model <m>] [--branch <name>] [--worktree <path>] [--base <ref>]`

- `--bug` and `--change` are exclusive; default `--change`.
- `--owner` defaults to `SVEGA_OWNER_ID`, else `git config user.email`, else the OS user name.
- `--base` defaults to the trunk ref found by the existing `trunkSha` lookup. `baseSha` is its commit.
- Binding:

| Flags | Ownership | Result |
| --- | --- | --- |
| `--worktree <path>` | `external` | Validated like `resolveExternalJobWorktree`: a worktree root, same Git common directory, on a branch, base is an ancestor of `HEAD`. `--branch`, if given, must equal that branch. |
| `--branch <name>` only | `vega` | Worktree created under `<cacheRoot>/worktrees/work-<id>` on that branch, created from base if absent. |
| neither | `vega` | Same, branch `svega/work-<id>`. |

- `createIsolatedWorktree` gains an optional `branch` parameter for the second row.
- A branch already bound to an open item is refused: `Branch <name> is bound to w2.`
- Output: `w3 framed (bug) on svega/work-w3 at <worktree>`, then `next:`.

### 5.2 `svega work repro <id> -- <command...> [--allow-pass] [--timeout-ms <n>]`

Runs the command against the base commit and records what happened. Split arguments at the first `--` (the existing `splitResolverArgs` pattern).

**Where it runs.**

- In the bound worktree, when its `HEAD` equals `baseSha` and `git status --porcelain --untracked-files=all` is empty. Recorded as `isolated: false`.
- Otherwise in a fresh detached worktree at `baseSha` under `<cacheRoot>/worktrees/repro-<id>-<n>`, hooks disabled, removed afterwards. Recorded as `isolated: true`. The command must then install what it needs; the output says so.

**How it runs.**

- The argument vector is executed directly, without a shell. A user who wants a shell writes `-- sh -c '...'`.
- Working directory is the worktree root. Default timeout 600,000 ms.
- Environment: receipt-signing keys removed (`withoutReceiptSigningKeys`), `SVEGA_VERIFIER_ID` and `SVEGA_OWNER_ID` removed, `TMPDIR` and `XDG_CACHE_HOME` pointed at a scratch directory under the cache.

**Refusals (nothing runs, exit 2).**

- Stage is not `framed`, or the item is a change without `--allow-pass`. (A change may record a passing characterization run with `--allow-pass`; it stays `framed`.)
- `evaluateBashCommand` blocks the joined command under the resolved policy. This covers core rules, pack `blockedCommands`, and nested `sh -c` scripts.
- The bound worktree is not the validated one (path changed, or a different common directory), or an isolated worktree path would resolve outside the cache root.

Trust stance: the repro command is typed by the caller, not declared by the repository, so repository trust approval is not required to run it. The stored argument vector lives in `work.json` outside the worktree, so no commit can change what the gate later re-runs.

**Outcome.**

| Kind | Exit code of command | Result |
| --- | --- | --- |
| bug | not 0, 126, or 127; no timeout; no signal | Proof with `expectation: 'fail'`; stage `repro-verified`; svega exits 0 |
| bug | 0, without `--allow-pass` | No proof; `reproAttempts + 1`; svega exits 1; `next:` offers fixing the command or `svega work stop <id> --reason not-reproduced` |
| bug | 0, with `--allow-pass` | Proof with `expectation: 'pass'`; stage `repro-verified`; flagged weak in status and in the verifier kickoff |
| either | 126, 127, timeout, or signal | No proof; svega exits 1: `The command did not run (exit 127). A repro must run and fail.` |
| change | 0, with `--allow-pass` | Proof with `expectation: 'pass'`; stage stays `framed` |

After an in-place run, tracked files must be unchanged. If `git status --porcelain` is no longer empty the proof is rejected with `The repro command modified tracked files: <paths>`, and nothing is reverted automatically.

When stderr matches a missing-dependency signature (`Cannot find module`, `ERR_MODULE_NOT_FOUND`, `ModuleNotFoundError`, `command not found`), the proof is still recorded and a warning is printed: the failure may not be the bug.

### 5.3 `svega work gate <id> [--test-mode <name>]`

Preconditions, after `reconcile`: stage is `building` or `gated`; the bound worktree is on the bound branch, clean, and `HEAD` differs from `baseSha`.

Steps, all in the bound worktree:

1. Snapshot the tree SHA (the technique in `withMissionSnapshot`: temporary index, `add --all`, `write-tree`). Export that helper from `src/runners/mission.ts` as `snapshotTreeSha`.
2. Run the same gate as `svega check` with base = merge-base of `HEAD` and `baseRef`.
3. Run the test mode: `--test-mode`, else `unit` when the resolved policy defines it (the rule `runMissionGate` already uses), else none. Repository-defined commands keep the existing trust requirement and its message.
4. If the item has a `ReproProof`, re-run its exact argument vector with the same environment rules. Required exit: 0, for both expectations. When the proof was `isolated`, the re-run uses a fresh detached worktree at `HEAD`, so both sides had the same environment.
5. Snapshot again. A different tree SHA fails the gate: `The worktree changed during the gate.`

Pass requires every check `pass` or `skip`, the test mode passing if one ran, the re-run exiting 0, and **at least one of**: a passing test mode, a passing repro re-run, a non-`skip` pack/custom check (including `guard.patternChecks`), or a non-`skip` built-in compiler/analyzer check (`tsc`, `vue-tsc`, `flutter`, `terraform`, `depcruise`, `js-syntax`). Built-in `suppression` and AST `policy` checks alone do not satisfy this. Otherwise the gate fails with `Nothing exercised this change. Run svega pack bootstrap.`

- Pass → `gated` with `GateProof`; `gate.json` written; exit 0.
- Fail → `building` with `lastGate`; exit 1; `next:` names the failing checks for the owner.

On pass, stdout ends with a ready-to-paste block. `<svegaRoot>` is resolved to the installed package root at run time.

```
Verifier kickoff — paste into a fresh agent that is not <ownerId>:

Read <svegaRoot>/skills/svega/worker.md before anything else.
You are the independent verifier for work item w3: "<title>" (bug).
Worktree: <worktreeRoot>   Branch: <branch>   Head: <headSha>   Base: <baseSha>
Contract: <contract or "none recorded">
Repro: `<command>` exited <exitCode> on base and 0 on head.   [or: "No failing repro was recorded."]
Gate: <summary>
Verify surface: <launch> / <smoke>   [only when the pack defines one]
Inspect `git diff <baseSha>...<headSha>` and exercise the behavior yourself. Do not rely on the builder's account.
When done, run exactly one of:
  svega work verdict w3 --pass --by <your-id> --evidence "<what you ran and saw>"
  svega work verdict w3 --pass-notes --by <your-id> --evidence "<...>" --summary "<notes>"
  svega work verdict w3 --fail --by <your-id> --evidence "<...>" --summary "<what is wrong>"
```

### 5.4 `svega work verdict <id> --pass|--pass-notes|--fail --by <verifierId> --evidence <ref> [--evidence <ref> ...] [--summary <text>]`

Preconditions, after `reconcile`: stage is `gated`; the worktree `HEAD` equals `gate.headSha` and is clean. Otherwise: `The gate is stale. Run svega work gate w3.`

1. `applyVerdict` rejects `verifierId === ownerId` before anything is written: `Verifier must differ from the owner (<id>).` There is no bypass flag on this command.
2. Compute `{ headSha, baseSha, patchId, deltaFingerprint, policyHash, gateLoosening }` with the existing `verdictPatch`.
3. Call the existing `recordVerdict` with: `prRef` = the pull-request number as a string when `item.pr` is known, else `work:<id>`; `ownerId`; `verifierId`; `decision`; `summary` (default: the title); `liveEvidence` = the `--evidence` values; `gateSummary` = `gate.summary`; `gateLoosening`; and the existing `verdictAuthPolicy(env)`.
4. `recordVerdict`'s rules apply unchanged: unauthorized verifier, a pass without evidence, or a pass with gate loosening and no countersign each throw. The loosening error adds `next: svega verdict countersign --pr <prRef>`.
5. Apply the result:
   - pass or pass-notes → `verified` with `WorkVerdictRef`.
   - fail → `building` with `lastVerdict`, `failedVerdicts + 1`. At 3, the item becomes `stopped` with reason `max-retries`.

Ledger and store are separate files. Order: ledger first, then store. If the store write fails, the next `reconcile` cannot invent a verdict, so the command prints the exact re-run line; `recordVerdict` replaces the record for the same `prRef`, making the re-run safe.

### 5.5 `svega work land <id> [--merge] [--mode full|stack] [--trunk <ref>]`

Preconditions, after `reconcile`: stage is `verified`.

1. Resolve the pull request: `item.pr`, else `gh pr view <branch> --json number,state,headRefOid`. None found: exit 1 with `next: gh pr create --head <branch>`.
2. Load the ledger record by `verdict.prRef`. `evaluateTrunkImpact` takes the record as an input and the pull-request number separately, so a record keyed `work:<id>` works unchanged.
3. Call `evaluateTrunkImpact` with `rebasedCount = item.rebases`, the current head, patch ID, delta fingerprint, policy hash, `stackMode = mode === 'stack'`, and `trunkRef` from `--trunk` or the default lookup.
4. Without `--merge`: print `formatLandingReportText` and stop. Exit 0 when the action is `merge`, else 1.
5. With `--merge`: call `executeSafeLanding({ repoRoot, prNumber, mode, impact })`.

| `SafeLandingResult.status` | Effect |
| --- | --- |
| `merged` | Confirm with `gh pr view <n> --json state,mergedAt,mergeCommit`. State `MERGED` → `merged` with `WorkLanding`. Anything else → stays `verified`, exit 1, `GitHub did not confirm the merge.` |
| `queued`, `pending-auto-merge` | `landingPending` set; stays `verified`; exit 0; `work status` completes it when the pull request shows merged |
| `verified` (stack mode) | Stays `verified`; exit 0; `next:` names the stack parent |
| `blocked`, `unconfirmed` | Stays `verified`; exit 1; the reason is printed |

Default mode is `full`. A `vega`-owned worktree is removed after `merged` if it is clean; the branch is left for the remote to delete.

### 5.6 `svega work stop <id> --reason <not-reproduced|expected-behavior|high-risk|operator-hold> [--note <text>]`

Addition to the seven requested subcommands: without it, `stopped` is reachable only through `max-retries`. `--note` is required for `high-risk` and `operator-hold`. A clean `vega`-owned worktree whose branch has no commits past `baseSha` is removed; otherwise it is kept and its path is printed.

### 5.7 `svega work status [--json]`

1. Collect one `WorkObservation` per open item (§6.2).
2. Apply `reconcile` under the store lock and save. Each change is printed: `w3 gated → building (gate stale)`.
3. Print the table, stuck findings, recurring mistake classes, and metrics.

```
ID  STAGE     KIND    OWNER   BRANCH           PR    CI       AGE   NOTE
w3  gated     bug     ana     svega/work-w3    #41   passing  2h    waiting for verifier
w4  building  change  ben     feat/export      -     -        26h   stuck: no commits for 26h

Recurring: missing-test-for-fix ×4, lockfile-drift ×2   (svega evolve mine)
Open 2 · merged 5 · stopped 1 · first-pass verify 80% · strong repro 4/5 · median framed→merged 6h
Remote: unavailable (gh not authenticated); showing local refs only
next: svega work next
```

Stuck findings:

| Condition | Finding |
| --- | --- |
| `framed` bug, branch has commits | `commits before repro proof` |
| `framed`, `repro-verified`, or `building` with no head movement for 24 h | `no commits for <n>h` |
| `gated` for 4 h | `waiting for verifier <n>h` |
| `verified` for 4 h with no `landingPending` | `verified, not landed` |
| CI failing | `CI failing` |
| Pull request closed without merge | `PR closed unmerged` |
| Worktree missing, or branch deleted | `worktree missing` / `branch missing` |
| Proof with `expectation: 'pass'` on a bug | `weak repro` |

Metrics (`WorkMetrics`): counts by stage; first-pass verify rate (verified items with `failedVerdicts === 0` over all verified or merged); strong-repro ratio (bugs past `framed` whose proof expects `fail`); median `framed`→`merged` duration from `history`; stale-gate count (observed `gated → building` events).

Recurring classes: the top three results of `mineMistakeClasses` by count. A mining failure omits the line.

Legacy: when `fleet.json` has open items, one line: `2 legacy fleet items (svega fleet audit)`.

`--json` prints `{ items, observed, stuck, recurring, metrics, remote }`. Exit code is 0 whether or not items are stuck.

### 5.8 `svega work next [--json]`

For every open item, one record: `{ id, stage, actor, action, command, kickoff? }`. It performs the same collect-and-reconcile as `status` first.

| Stage and condition | Actor | Command | Kickoff |
| --- | --- | --- | --- |
| `framed` bug | owner | `svega work repro <id> -- <failing command>` | Builder prompt: reproduce first, in `<worktree>` |
| `framed` change | owner | none (commit on `<branch>` in `<worktree>`) | Builder prompt with contract |
| `repro-verified` | owner | none (commit the fix) | Builder prompt with repro command |
| `building`, clean, has commits | owner | `svega work gate <id>` | — |
| `building`, dirty | owner | commit, then `svega work gate <id>` | — |
| `building` with `lastGate` | owner | fix `<failing>`, then `svega work gate <id>` | — |
| `building` with `lastVerdict` | owner | address the verifier's summary, then gate | Builder prompt quoting the summary |
| `gated` | verifier | `svega work verdict <id> --pass\|--pass-notes\|--fail --by <id> --evidence <ref>` | Verifier kickoff (§5.3) |
| `verified`, no pull request | owner | `gh pr create --head <branch>` | — |
| `verified`, action `merge` | lander | `svega work land <id> --merge` | — |
| `verified`, action `rebase-required` | owner | `git rebase <trunk>` in `<worktree>`, then gate | — |
| `verified`, `landingPending` | none | wait; `svega work status` | — |

Builder prompts also begin with the `worker.md` line. Text output prints each record as a header line (`w3 [gated] verifier`), the command, and the full kickoff text when one exists. `--json` carries the same kickoff as a string.

## 6. Layering

`src/core/*` imports neither `src/runners/*` nor `src/adapters/*`. The split:

### 6.1 `src/core/work.ts` (layer 2)

Store, validation, ID allocation, every pure transition, `reconcile`, `nextAction`, `stuckFindings`, `computeWorkMetrics`, and text formatting (`formatWorkStatusText`, `formatWorkNextText`, `verifierKickoff`, `builderKickoff`). Imports: `../types.js`, `./cache.js`, `./lock.js`. It spawns nothing.

### 6.2 `src/runners/work.ts` (layer 3)

Everything that executes, each with an injected executor for tests:

```ts
export function runReproCommand(options: { argv: readonly string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; scratchRoot: string; executor?: WorkExecutor }): Promise<ReproRun>;
export function runWorkGate(options: { item: WorkItem; check: () => Promise<GateReport>; test?: () => Promise<TestRunResult>; rerunRepro?: () => Promise<ReproRun>; snapshot: () => Promise<string> }): Promise<GateOutcome>;
export function observeWork(options: { item: WorkItem; trunkRef: string; ledgerRecord?: VerdictRecord; executor?: WorkExecutor; remoteTimeoutMs?: number }): Promise<WorkObservation>;
```

- `observeWork` runs local Git reads, then `gh pr view <branch> --json number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup`. Each `gh` call has a 5-second timeout; all remote calls for one command share a 15-second budget. Missing binary, non-zero exit, timeout, or unparseable JSON each produce `remote: { available: false, reason }` and never an error.
- Imports: `../core/*`, `./generic.js`, `./mission.js` (for `snapshotTreeSha`). No adapter import.

### 6.3 `src/cli.ts` (layer 5)

The `work` handler: argument parsing, binding resolution (calls `createIsolatedWorktree` and `removeIsolatedWorktree` from `src/adapters/orchestrators.ts`), the lock choreography of §4.3, calls into `gate()`, `executeTestMode`, `verdictPatch`, `recordVerdict`, `evaluateTrunkImpact`, `executeSafeLanding`, `mineMistakeClasses`, and printing. Worktree creation stays in the adapter; the runner receives paths.

### 6.4 Result

No change to `.dependency-cruiser.cjs`. `core/work.ts` has no upward import; `runners/work.ts` imports no adapter; the adapter imports no runner.

## 7. Backwards compatibility

- `fleet`, `mission`, `verdict`, and `land` keep their handlers, flags, output, exit codes, and store files (`fleet.json`, `verdicts.json`). No existing test is edited.
- Reuses the `CommandDefinition` fields from Spec 02 (`group` and `primary`): `work` is added with `group: 'work', primary: true`; `fleet` drops `primary: true` and moves to `group: 'plumbing'` alongside `mission`, `verdict`, and `land` (which already omit `primary: true`). Default `--help` shows `work` and omits plumbing commands; `svega help --all` lists all four under `"Plumbing"`; `svega <plumbing-command> --help` works as before.
- `work` and the plumbing commands share one verdict ledger, so `svega verdict check --pr <n>` and `svega land check --pr <n>` see verdicts recorded through `work verdict`, and the reverse.
- The fleet store is neither read for transitions nor written by `work`. There is no migration; `work status` only counts open legacy items.
- `svega verdict record --fleet-id` continues to advance fleet items.
- Skills: `skills/svega/SKILL.md` and `skills/svega/playbooks/{change,bug-fix,fleet,land}.md` switch to `work` commands (`skills/svega-autopilot/SKILL.md` remains a thin alias to `../svega/SKILL.md`); plumbing commands remain documented under `references/cli.md`.

## 8. Edge cases

| Case | Behavior |
| --- | --- |
| Not a Git repository | `Run svega work inside a Git repository.` |
| Unknown ID | `No work item w9. Open items: w3, w4.` |
| Two terminals mutate the store | Second waits up to 5 s on the lock, then fails with the lock message |
| Gate while builder edits | Second snapshot differs; gate fails |
| Force-push or amend after gate | `reconcile` returns the item to `building` |
| Rebase after verdict, same patch | Stays `verified`; `rebases + 1`; third rebase yields the existing `hold-third-rebase` action |
| Branch deleted, pull request merged | `merged` from the remote observation |
| Squash merge, no `gh` | Cannot be observed locally; stays `verified` with finding `verified, not landed`. Documented limitation. |
| Detached `HEAD` in an external worktree | `work add` refuses: the worktree must be on a branch |
| Base ref moves | `baseSha` is fixed at add time; once the branch merges or rebases onto the newer base ref, the gate and the review use `merge-base(HEAD, baseRef)` |
| Repro proof larger than cap | Files truncated with a marker; digests cover full output |
| Store file from a newer version | `Invalid work store` with the version found; no write |

## 9. Tests

- `src/core/work.test.ts`: every row of §4.1 as a passing case; every other pair as a throwing case (generated from the stage list); `reconcile` rules; `nextAction` table; store validation and lock retry.
- `src/runners/work.test.ts`: repro outcomes by exit code; timeout; environment scrubbing; offline observation.
- `src/cli.test.ts`: the end-to-end flows in §10.

Type-level tests in `src/core/work.test.ts` use assignments that must fail to compile, written as assertions that a helper type resolves to `never`, so no suppression directive is needed.

## 10. Acceptance checks

1. **No stage argument.** `svega work --help` and every `work` subcommand's `--help` contain no `--stage`. The option table for `work` has no key named `stage`.
2. **Types forbid proofless stages.** A helper type `Extract<WorkItem, { stage: 'merged' }>['landing']` is `WorkLanding`; `Extract<WorkItem, { stage: 'building'; kind: 'bug' }>['repro']` is `ReproProof` (not optional). Verified by `tsc`.
3. **Illegal transitions throw.** For every `(stage, operation)` pair not in §4.1, the core function throws and the stored file is byte-identical afterwards.
4. **Repro executes.** `svega work repro w1 -- node -e "console.log('boom'); process.exit(3)"` records `exitCode: 3`, `stdoutDigest` equal to the SHA-256 of `boom\n`, and `baseSha` equal to the base commit; `repro-1.stdout` under the state directory contains `boom`.
5. **Passing repro on a bug is refused.** `-- node -e "process.exit(0)"` exits 1, leaves the stage `framed`, and increments `reproAttempts`. With `--allow-pass`, the stage is `repro-verified` and `expectation` is `pass`.
6. **Exit 127 is not a reproduction.** `-- definitely-not-a-command` exits 1 with stage `framed`.
7. **Blocked commands are refused.** `-- git push --force origin main` exits 2 and nothing runs.
8. **Signing keys do not leak.** With a receipt-signing key set in the environment, a repro command that prints its environment shows no such variable.
9. **Bug cannot skip repro.** With commits on a `framed` bug's branch, `svega work gate w1` exits non-zero and `work status` shows `commits before repro proof`.
10. **Fail-to-pass is required.** With a repro that still fails on head, `work gate` exits 1 and the stage is `building`. After the fix, it exits 0, the stage is `gated`, and `gate.reproRerun.exitCode` is 0.
11. **Gate binds the tree.** `GateProof.treeSha` equals `git rev-parse HEAD^{tree}`. Committing again and running `work status` moves the item to `building`.
12. **Vacuous gate does not pass.** A change item in a repository with no pack, no test mode, and no repro: `work gate` exits 1 with `Nothing exercised this change.`
13. **Kickoff is complete.** Passing-gate stdout contains the `worker.md` line as the first line of the kickoff, the item ID, head SHA, and all three `svega work verdict` forms.
14. **Owner cannot verify.** `work verdict w1 --pass --by <ownerId> --evidence x` exits non-zero; `verdicts.json` and `work.json` are unchanged.
15. **Verdict reaches the ledger.** After a passing verdict, `svega verdict check --pr work:w1` (plumbing) exits 0 and reports the same patch ID.
16. **Gate loosening needs a countersign.** With a diff that weakens a gate config, `work verdict --pass` exits non-zero and names `svega verdict countersign`.
17. **Third failed verdict stops the item.** After three `--fail` verdicts the stage is `stopped` with reason `max-retries`.
18. **Land confirms.** With a fake `gh` reporting `MERGED`, `work land w1 --merge` ends at `merged` with `landing.prNumber` set. With a fake reporting `OPEN` after merge, the stage stays `verified` and exit is 1.
19. **Unverified work cannot land.** `work land` on a `gated` item exits non-zero and names `svega work verdict`.
20. **Status self-observes offline.** With `gh` absent from `PATH`, `work status` exits 0, prints `Remote: unavailable`, and still moves a `repro-verified` item with new commits to `building`.
21. **Next covers every open item.** `work next --json` returns exactly one record per open item, each with non-empty `actor` and `action`; `gated` items carry a `kickoff`.
22. **Every command ends with `next:`.** The last non-empty stdout line of each `work` subcommand starts with `next:`.
23. **Shared across worktrees.** `work add` in one worktree is visible to `work status` in another worktree of the same repository; `git status --porcelain` is empty in both.
24. **Concurrent adds.** Twenty parallel `work add` processes produce twenty distinct IDs and a valid store.
25. **Plumbing intact.** The v0.1.0 test suite passes unmodified. `svega --help` does not list `fleet`, `mission`, `verdict`, or `land`; `svega help --all` lists all four; each one's `--help` output is byte-identical to v0.1.0.
26. **Layers.** `npm run lint:self` passes with an unchanged `.dependency-cruiser.cjs`.
27. **Gate.** `npm run check` passes.
