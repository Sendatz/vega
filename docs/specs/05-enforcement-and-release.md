# Spec 05 — Landing guard, SessionStart nudge, and the v0.2.0 release (PR 6)

Status: implementation-ready. Target: `@sendatz/vega` 0.2.0. Baseline: v0.1.0 source tree.

## 1. Problem and outcome

Three gaps remain after Specs 01–04:

1. An agent can run `gh pr merge` or push straight to the default branch and skip the verdict and landing checks entirely. Those checks only run when the agent chooses to call them.
2. A user who installed Vega but never set up a pack gets no signal that the gate covers almost nothing.
3. v0.1.0 is not published. There is no release workflow.

This spec adds a pack rule that makes the existing PreToolUse hook refuse an unverified landing, a one-line session-start nudge for bare repositories, and the release process for 0.2.0.

## 2. Depends on

| From | Contract |
| --- | --- |
| Wave 1 | `src/core/readiness.ts` exporting a function that returns `ReadinessReport` with `level: 'bare' \| 'bootstrapped' \| 'governed'` |
| Spec 04 | `work.json` store and `WorkItem` (to name `svega work land <id>` in messages). Absent store → messages fall back to `svega land check --pr <n>`. |
| v0.1.0 | `evaluateTrunkImpact`, `checkVerdictValidity`, `loadSharedVerdictLedger`, the guard-engine tokenizer, the hook bridge |

## 3. `landing: required` pack rule

### 3.1 Schema

Chosen form: a key under `guard`.

```ts
export interface LandingVerdictRule {
  readonly enabled: boolean;
  readonly enforce?: EnforcementLevel;
  readonly branches?: readonly string[];
}

export interface PolicyPackManifest {
  // ...
  readonly guard?: {
    readonly protectedPaths?: readonly ProtectedPathRule[];
    readonly blockedCommands?: readonly BlockedCommandRule[];
    readonly requireLandingVerdict?: LandingVerdictRule;
  };
}
```

```json
{ "guard": { "requireLandingVerdict": { "enabled": true, "enforce": "locked", "branches": ["main", "release/*"] } } }
```

Why `guard` and not a new top-level `landing` key:

- It is enforced by the same hook as the other guard rules and follows the same `enforce` semantics.
- v0.1.x rejects unknown top-level manifest keys and tolerates unknown keys inside `guard`. A top-level key would make every 0.1.x client fail to load a shared pack. The `guard` key loads everywhere.

Stated cost: a 0.1.x client loads the pack and does not enforce the rule. `svega pack explain` on 0.2.0 shows the rule; teams that need it enforced set a minimum version in their install instructions. The hook is a seatbelt for agents; server-side branch protection remains the control that cannot be skipped.

### 3.2 Validation (`src/core/policy-pack.ts`)

Add to the `guard` validator's optional fields:

```ts
requireLandingVerdict: object({ enabled: boolean }, { enforce: oneOf('default', 'locked'), branches: arrayOf(nonEmpty) })
```

`branches` entries are branch names or globs evaluated with the existing `matchesPolicyPattern`. An empty array is a validation error.

### 3.3 Merge and resolution

`ResolvedPolicySet` gains:

```ts
readonly landing?: {
  readonly enabled: boolean;
  readonly enforce: EnforcementLevel;
  readonly branches?: readonly string[];
  readonly origin: string;
};
```

- Layers apply in `PACK_LAYER_ORDER`. A later layer replaces the rule as a whole unless the current value is `locked` and came from a governance layer (the existing `canReplace` test). A project pack therefore cannot turn off an org pack's locked rule.
- Rule ID in messages, `lockedRuleIds`, and `pack explain`: `landing/required`.
- `branches` omitted → the repository's default branch, resolved at evaluation time: `refs/remotes/origin/HEAD`, else the first existing of `main`, `master`, `trunk`.
- `scopedPolicy` in the hook bridge treats it like any other rule: outside managed scopes, only a `locked` rule survives.
- `formatPolicyExplainText` prints `Landing: verdict required on <branches> (<origin>, locked|default)`.

## 4. PreToolUse enforcement

### 4.1 Detection: `detectLandingCommands` in `src/core/guard-engine.ts`

Pure and synchronous. It reuses the module's tokenizer, so wrappers (`command`, `exec`, `env`, `sudo`, `time`), Git global options, command chains, and nested `sh -c` / `bash -c` scripts are handled the same way as for blocked commands. Export the function; keep the helpers private.

```ts
export type PullRequestSelector =
  | { readonly type: 'number'; readonly number: number }
  | { readonly type: 'branch'; readonly branch: string }
  | { readonly type: 'current' };

export type LandingIntent =
  | { readonly kind: 'pr-merge'; readonly selector: PullRequestSelector; readonly repo?: string; readonly gitDir?: string }
  | { readonly kind: 'push'; readonly remote?: string; readonly targets: readonly { readonly source?: string; readonly destination: string; readonly delete: boolean }[]; readonly everyBranch: boolean; readonly usesUpstream: boolean; readonly gitDir?: string };

export function detectLandingCommands(command: string): readonly LandingIntent[];
```

| Command form | Intent |
| --- | --- |
| `gh pr merge 41`, `gh pr merge #41` | `pr-merge`, number 41 |
| `gh pr merge https://<host>/<org>/<repo>/pull/41` | `pr-merge`, number 41, `repo` from the URL |
| `gh pr merge feature-x` | `pr-merge`, branch |
| `gh pr merge` | `pr-merge`, current |
| `gh -R org/repo pr merge 41`, `gh pr merge 41 --repo org/repo` | `repo` set |
| `gh api repos/<org>/<repo>/pulls/41/merge` with `-X PUT` or `--method PUT` | `pr-merge`, number 41, `repo` set |
| `git push origin main`, `git push origin HEAD:main`, `git push origin x:refs/heads/main` | `push`, destination `main` |
| `git push origin :main`, `git push --delete origin main` | `push`, `delete: true` |
| `git push`, `git push origin` | `push`, `usesUpstream: true` |
| `git push --all`, `git push --mirror` | `push`, `everyBranch: true` |
| `git push origin v1.2.0`, `git push --tags`, destination under `refs/tags/` | no intent |
| `git -C <dir> push ...` | `gitDir` set |
| `git push --dry-run ...`, `gh pr merge --help` | no intent |

Flags to `gh pr merge` (`--squash`, `--auto`, `--admin`, `--delete-branch`, `--match-head-commit`) do not change detection. A leading `+` on a refspec is stripped; force pushes are already blocked by `core/no-force-push`.

Not intercepted, and documented as such: merges through a web UI, direct HTTP calls (`curl`), and merge tools exposed by MCP servers. The PreToolUse matchers cover shell and file-write tools only.

Vega's own `svega work land --merge` and `svega land merge` are not matched: the command line contains neither `gh pr merge` nor `git push`, and the `gh` call they make is a child process, not an agent tool call.

### 4.2 Evaluation: `src/core/landing-guard.ts` (layer 2)

```ts
export interface LandingGuardInput {
  readonly intent: LandingIntent;
  readonly repoRoot: string;
  readonly repoSlug?: string;
  readonly rule: NonNullable<ResolvedPolicySet['landing']>;
  readonly ledger: readonly VerdictRecord[];
  readonly workItems: readonly WorkItem[];
  readonly policyHash: string;
  readonly authPolicy?: VerdictAuthPolicy;
  readonly resolvePullRequest: (selector: PullRequestSelector) => Promise<{ readonly number: number; readonly headBranch: string; readonly baseBranch: string; readonly headSha?: string } | undefined>;
  readonly deadlineMs: number;
}

export function evaluateLandingGuard(input: LandingGuardInput): Promise<GuardVerdict>;
```

It reads Git and the ledger. It writes nothing, fetches nothing, and takes no lock.

**`pr-merge`**

1. `intent.repo` names a different repository than `repoSlug` → allow. Policy and ledger belong to the current repository.
2. Resolve the pull request:
   - A work item whose `pr` or `binding.branch` matches supplies number, head branch, and base (`binding.baseRef`).
   - Otherwise `resolvePullRequest` (the CLI implements it with `gh pr view <selector> --json number,headRefName,baseRefName,headRefOid`, 3-second timeout).
   - Unresolved → block: `Could not identify the pull request to check its verdict.`
3. Base branch does not match `rule.branches` → allow.
4. Local head: `refs/heads/<headBranch>`, else `refs/remotes/origin/<headBranch>`. Missing, or different from `headSha` when known → block: `The local branch is not the pull request head. Run git fetch, then retry.`
5. Find the verdict record, first match wins: `verdictPrKey(number)`; the matching work item's `verdict.prRef`; any record whose `patchId` equals the current patch ID.
6. Call `evaluateTrunkImpact` with that record (or none), the current head, patch ID, delta fingerprint, `policyHash`, `authPolicy`, `rebasedCount` from the work item (else 0), and trunk = the base branch's remote-tracking ref.
7. Action `merge` → allow. Any other action → block with the text below.

**`push`**

1. Resolve destinations. `usesUpstream` → the current branch's upstream branch name, else its own name. `everyBranch` → every local branch.
2. No destination matches `rule.branches` → allow.
3. For each matching destination:
   - `delete` → block: `Deleting <branch> is a landing action.`
   - Source commit already contained in `refs/remotes/<remote>/<destination>` → allow (nothing new lands).
   - Otherwise compute the patch ID of `<remote>/<destination>...<source>` and look for a record with that `patchId`. Run `checkVerdictValidity` with the source head, that patch ID, the delta fingerprint, and `policyHash`. Valid, decision `pass` or `pass-notes`, and no unverified gate loosening → allow. Otherwise block.

**Fail closed.** Any thrown error, any step exceeding `deadlineMs` (5,000), or an unreadable ledger blocks: `Could not verify landing evidence: <error>.`

**Messages.** All use the existing format `svega blocked [landing/required] (<origin>)<locked>: <reason> Try <suggestedCommand>`.

| `LandingAction` or condition | Reason | Suggested command |
| --- | --- | --- |
| `blocked-no-verdict` | `PR #41 has no independent passing verdict for its current patch.` | `svega work land w3` when a work item maps, else `svega land check --pr 41` |
| `blocked-unverified-loosening` | `PR #41 loosens a gate and has no countersign.` | `svega verdict countersign --pr 41` |
| `rebase-required` | `PR #41 is behind <trunk>; its verdict must be checked against the rebased result.` | `svega work land w3` or `svega land check --pr 41` |
| `check-merge-result` | `PR #41 merges cleanly but the result differs from what was verified.` | same |
| `hold-third-rebase` | `PR #41 has been rebased three times; an operator must release it.` | same |
| Direct push, no valid verdict | `Pushing to <branch> lands unverified commits.` | `svega work land w3` when a work item's branch matches the source, else `svega land check --pr <n>`; with neither, `svega work status` |

A verified change is always told to land through `svega work land <id> --merge`, which pins the merge to the verified head commit.

### 4.3 Wiring: `src/cli.ts` `hook` and `src/adapters/hook-bridge.ts`

`evaluateHookEvent` stays synchronous and unchanged. The landing step is added in the CLI handler after it:

```
parse payload → resolve repository and policy → evaluateHookEvent
  blocked → emit and exit 2                       (unchanged)
  allowed, event is bash, policy.landing?.enabled:
      intents = detectLandingCommands(command)
      none → emit allow                            (no Git call, no file read)
      for each intent:
          intent.gitDir set → re-resolve repository and policy for that directory
          verdict = evaluateLandingGuard(...)
          blocked → emit and exit 2
      emit allow
```

- Export `renderHookVerdict(harness, verdict): HookResult` from the hook bridge (today's private output builder), so the CLI emits the harness-correct form: stderr and exit 2 for Claude Code and Codex; `{ "decision": "deny", "reason" }` for Gemini and Build; `{ "permission": "deny", ... }` for Cursor.
- The existing `catch` in the hook handler already turns any error into a deny. It stays the outer safety net.
- Cost when the rule is off or the command is not a landing command: one extra pure function call.
- Layering: `core/guard-engine.ts` and `core/landing-guard.ts` import only core. The hook bridge imports no runner. The CLI supplies `resolvePullRequest`.

### 4.4 Works without the `/svega` skill

The rule is resolved from the working directory by the installed hook. No skill needs to be loaded and no agent cooperation is needed. The block message is self-contained: it states what is missing and the one command that fixes it. An agent running a different workflow skill sees the refusal as ordinary tool output and can act on it.

## 5. SessionStart nudge

### 5.1 Harness audit

Checked against vendor documentation and public reports in December 2026. The installer registers the event only where the event name, configuration shape, and output channel are all documented and reported to work.

| Harness (`harness-installer.ts` key) | Session-start event | Finding | Register |
| --- | --- | --- | --- |
| `claude` | `SessionStart` in `settings.json`, matchers `startup`, `resume`, `clear`, `compact` | Documented. Hook stdout and `hookSpecificOutput.additionalContext` both reach the model's context. | **Yes** |
| `codex` | `SessionStart` in `hooks.json`, matcher such as `startup\|resume` | Documented, same grouped shape as its `PreToolUse`. `additionalContext` is the documented context channel. | **Yes** |
| `gemini` | `SessionStart` in `settings.json` | Documented. Advisory only (cannot block startup). Stdout must be JSON. `hookSpecificOutput.additionalContext` and `systemMessage` are documented. Hooks are on by default from CLI 0.26.0. | **Yes** |
| `cursor` | `sessionStart` in `hooks.json` | Event exists, but several public reports across versions say the returned `additional_context` is accepted and never reaches the agent, and plain-text stdout is rejected. | **No** |
| `windsurf` | none | Published events are pre/post read, write, run-command, MCP-tool, and `pre_user_prompt`. No session-start event. `pre_user_prompt` fires on every prompt and is not a substitute. | **No** |
| `opencode` | none confirmed | Plugins receive session events, but no documented, stable way for an event handler to add model context was confirmed in this audit. | **No** |
| `build` | not confirmed | Its `PreToolUse` file follows the Claude-style shape; no session-start documentation was confirmed. | **No** |
| `t3` | n/a | Provider harnesses carry their own hooks. | **No** |

Implementation rule: a `SESSION_START_HARNESSES` constant (`['claude', 'codex', 'gemini']`) is the only source of truth. Adding a harness requires a documentation link in the pull request and an installer fixture test. The implementer re-checks the three "Yes" rows against current vendor documentation before merge and removes any row that no longer holds.

### 5.2 Registered configuration

The installer adds one more event to the `HookRegistration` of each supported harness. No key other than those shown is written. No `timeout` key is written, because its unit differs between harnesses; the command enforces its own budget.

Claude Code (`settings.json`) and Codex (`hooks.json`):

```json
{ "hooks": { "SessionStart": [ { "matcher": "startup", "hooks": [ { "type": "command", "command": "<svega> hook session-start claude" } ] } ] } }
```

Codex uses the same structure with `... session-start codex`. Gemini (`settings.json`):

```json
{ "hooks": { "SessionStart": [ { "matcher": "startup", "hooks": [ { "type": "command", "command": "<svega> hook session-start gemini" } ] } ] } }
```

Installer changes:

- `isSvegaHookCommand` accepts two forms: `hook <target>` and `hook session-start <target>`, with `<target>` in the existing valid set. Without this, uninstall and re-install would not recognize the new entry as Vega-owned.
- The per-config ownership state already records entries per event, so uninstall removes the `SessionStart` entry and restores any pre-existing value.
- `svega init --dry-run` lists the event in its plan.
- `inspectHarnessStatuses` reports `sessionStartInstalled` for the three harnesses; `svega doctor` does not warn when it is absent on unsupported harnesses.

### 5.3 `svega hook session-start <claude|codex|gemini>`

`hook` usage becomes `<claude|codex|cursor|build|gemini> | session-start <claude|codex|gemini>`.

Behavior:

1. Read stdin (the harness payload) if present; take `cwd` from it, else the process working directory. Unparseable input is ignored.
2. Not inside a Git worktree → silent.
3. `SVEGA_SESSION_NUDGE=off` → silent.
4. Compute readiness with offline pack resolution: no network, no pack sync, no cache or config write, no lock.
5. `readiness.level !== 'bare'` → silent. `bare` → one line:

   `Vega: no Policy Pack applies here. The gate covers only built-in checks. Type /svega to set one up.`

Output form:

| Harness | Silent | Nudge |
| --- | --- | --- |
| `claude`, `codex` | empty stdout | `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"<line>"}}` |
| `gemini` | `{}` | `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"<line>"},"systemMessage":"<line>"}` |

Rules:

- Exit code is always 0. Any error, and any run past an internal 2-second deadline, produces the silent form. This hook informs; it never blocks a session. (The PreToolUse hook is the opposite and fails closed.)
- It never prints to stderr.
- It never triggers `pack bootstrap`, never writes state, and has no once-per-day memory (that would need a write).
- The readiness function lives in core; the handler is in `src/cli.ts`; the output builder `renderSessionStart(harness, line | undefined)` is in the hook bridge. No runner is involved.

## 6. Layer compliance

| File | Layer | Change |
| --- | --- | --- |
| `src/types.ts` | 1 | `LandingVerdictRule`; `guard.requireLandingVerdict`; `ResolvedPolicySet.landing` |
| `src/core/policy-pack.ts` | 2 | validator, merge, explain |
| `src/core/guard-engine.ts` | 2 | `detectLandingCommands` |
| `src/core/landing-guard.ts` | 2 | `evaluateLandingGuard` (imports `./landing.js`, `./verdict-ledger.js`, `./policy-pack.js`, `./git.js`) |
| `src/adapters/hook-bridge.ts` | 4 | exports `renderHookVerdict`, `renderSessionStart` |
| `src/adapters/harness-installer.ts` | 4 | `SessionStart` registration; ownership matcher |
| `src/cli.ts` | 5 | landing step in `hook`; `hook session-start` |

No change to `.dependency-cruiser.cjs`.

## 7. Release v0.2.0

### 7.1 Files

**`package.json`**: `"version": "0.2.0"`. Confirm `files` includes every new skill path (`skills/svega/worker.md`, `discipline.md`, `playbooks/`). `package-lock.json` version updated by `npm install --package-lock-only`.

**`CHANGELOG.md`** (Keep a Changelog; date filled on release day):

```markdown
## [0.2.0] - YYYY-MM-DD

### Added
- `svega work`: one state machine per piece of work (`add`, `repro`, `gate`, `verdict`, `land`, `status`, `next`, `stop`). Stages advance only through recorded proof or observed Git and pull-request state.
- `svega pack bootstrap`: proposes a project Policy Pack from the repository's own scripts, CI, and conventions; `--apply` writes, pins, trusts, and baselines it.
- `svega pack promote`: bundles a project pack for a team or organization and prints the install commands.
- `guard.patternChecks` and `svega pack add-rule`: trust-free declarative regex rules evaluated in-process on changed files, with automatic SHA-256 re-pinning.
- `guard.requireLandingVerdict`: the PreToolUse hook refuses `gh pr merge` and direct pushes to protected branches without a valid independent verdict.
- SessionStart nudge for repositories with no applicable pack (Claude Code, Codex, Gemini CLI).
- `verify.surfaces`: record how to launch and smoke-test what the repository ships.
- `/svega` router skill with playbooks and worker rules; readiness levels; check status `skip`; built-in `js-syntax` (`node --check`) for `generic` repositories; UI-change verification advisory; `svega pack add --trust`.

### Changed
- `svega --help` shows seven primary commands: `init`, `status`, `check`, `pack`, `work`, `trust`, `doctor`. `svega help --all` shows the rest.
- `svega pack init --scope project` requires a match selector.
- Independent verifier is required by default.

### Deprecated
- `fleet`, `mission`, `verdict`, and `land` remain available as plumbing and are hidden from default help. Use `svega work`.

### Security
- Bootstrap preview executes nothing from the repository; `--apply` is the explicit trust step.
- Repro commands run without receipt-signing keys in their environment.
```

Wave 1 entries are confirmed against what PRs 2–3 actually merged before release.

**`README.md` and `README.ja.md`** (kept in step, same section order):

| Section | Change |
| --- | --- |
| Quickstart | `npm install -g @sendatz/vega`, then `svega init`, `svega pack bootstrap`, `svega pack bootstrap --apply`, `svega check`. Remove "once published". |
| Command Map | Seven primary commands first; one row each for `pack bootstrap`, `pack promote`, and the `work` subcommands; plumbing in a collapsed list pointing to `svega help --all`. |
| New: "One item, one path" | The stage diagram from Spec 04 and a six-line transcript: `work add --bug` → `work repro` → `work gate` → `work verdict` → `work land --merge`. |
| New: "Landing guard" | The JSON snippet from §3.1, what is blocked, what is not intercepted, and the note about branch protection. |
| Adoption levels | Mapped to `bare`, `bootstrapped`, `governed`. |
| Skills | `/svega` is the single entry point; the session-start nudge and `SVEGA_SESSION_NUDGE=off`. |

**`SECURITY.md`**: supported versions `0.2.x`; add the bootstrap trust boundary and the landing guard's limits.

### 7.2 `.github/workflows/release.yml`

One tarball is built, tested on both platforms, and published unchanged.

```yaml
name: release

on:
  push:
    tags: ['v*']

permissions:
  contents: read

concurrency:
  group: release-${{ github.ref }}
  cancel-in-progress: false

jobs:
  build:
    runs-on: ubuntu-latest
    outputs:
      tarball: ${{ steps.pack.outputs.tarball }}
      dist-tag: ${{ steps.version.outputs.dist-tag }}
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - id: version
        run: |
          version="$(node -p "require('./package.json').version")"
          test "v${version}" = "${GITHUB_REF_NAME}"
          grep -q "^## \[${version}\]" CHANGELOG.md
          case "${version}" in *-*) echo "dist-tag=next" >> "$GITHUB_OUTPUT" ;; *) echo "dist-tag=latest" >> "$GITHUB_OUTPUT" ;; esac
      - run: npm ci
      - run: npm run check
      - run: npm audit
      - run: npm audit signatures
      - id: pack
        run: echo "tarball=$(npm pack --silent)" >> "$GITHUB_OUTPUT"
      - run: node scripts/release-audit.mjs "${{ steps.pack.outputs.tarball }}"
      - uses: actions/upload-artifact@v4
        with:
          name: tarball
          path: ${{ steps.pack.outputs.tarball }}
          if-no-files-found: error

  smoke:
    needs: build
    strategy:
      fail-fast: true
      matrix:
        os: [ubuntu-latest, macos-latest]
    runs-on: ${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - uses: actions/download-artifact@v4
        with:
          name: tarball
      - run: node scripts/tarball-smoke.mjs "${{ needs.build.outputs.tarball }}"

  publish:
    needs: [build, smoke]
    runs-on: ubuntu-latest
    environment: npm
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          registry-url: https://registry.npmjs.org
      - uses: actions/download-artifact@v4
        with:
          name: tarball
      - run: npm publish "${{ needs.build.outputs.tarball }}" --provenance --access public --tag "${{ needs.build.outputs.dist-tag }}"
```

Notes:

- **OIDC Trusted Publishing.** No registry token is stored or passed. The registry needs npm CLI 11.5.1 or later; Node 24 ships one, which is why only the publish job uses it. `id-token: write` is granted to that job alone. The job must not set `NODE_AUTH_TOKEN`.
- **One-time registry setup** (manual, by a maintainer): on the package's registry settings, add a trusted publisher with this repository, workflow file `release.yml`, and environment `npm`. If the registry requires the package to exist before a publisher can be configured, publish `0.2.0-rc.0` once by hand with two-factor authentication under dist-tag `next`, from a clean checkout of its tag, then configure the publisher.
- **Environment `npm`**: create it in the repository settings; adding required reviewers makes each publish a deliberate approval.
- **`scripts/tarball-smoke.mjs`**: move the inline smoke test from `ci.yml` into this script and call it from both workflows. It installs the tarball into a temporary prefix and runs, with `SVEGA_CACHE_DIR` and `--home` pointing at temporary directories: `svega --version` (equals the package version), `svega --help` (lists the seven primary commands), `svega help --all`, `svega check --full --json` in a sample repository, `svega pack bootstrap --json` in the same repository (and asserts the sample repository is unchanged), `svega work add "smoke" --change` then `svega work status --json`, and `printf '{}' | svega hook session-start claude` (exit 0).
- **`ci.yml`**: keeps its matrix; replaces the inline smoke with the script; `npm audit --audit-level=high` stays for pull requests so a new low-severity advisory does not block unrelated work. The release job uses plain `npm audit`.
- Optional hardening, same pull request or later: pin each action to a commit SHA.

### 7.3 `scripts/release-audit.mjs`

Reads the packed tarball's file list and contents. Fails with a list of `file:line` hits for:

- Absolute home-directory paths on any platform (macOS, Linux, Windows user directories).
- Email addresses other than the documented security contact.
- Token shapes: registry tokens, source-host personal access tokens, cloud access-key IDs, private-key headers.
- Legacy brand references (the list the self-gate already uses).
- Files that should not ship: `*.test.js`, `*.map` (unless intended), `.env*`, anything outside the `files` allowlist.

It also runs the self-gate's hardcoded-path rule over `skills/` and `docs/`, which the self-gate does not scan today.

### 7.4 Pre-release checklist

Run in order. Each line has a pass condition.

| # | Step | Pass condition |
| --- | --- | --- |
| 1 | PRs 2–6 merged to `main`; working tree clean | `git status --porcelain` empty on `main` at the release commit |
| 2 | CI on the release commit | Both `ubuntu-latest` and `macos-latest` jobs green |
| 3 | Local gate | `npm ci && npm run check` exits 0 |
| 4 | Vulnerabilities | `npm audit` reports 0 at every severity; `npm audit signatures` passes |
| 5 | Tarball contents | `npm pack --dry-run --json` lists only `bin/`, `dist/`, `skills/`, docs, license, and manifests; no test files |
| 6 | Installed-tarball smoke | `node scripts/tarball-smoke.mjs <tarball>` exits 0 on macOS and Linux |
| 7 | Zero-leak audit, package | `node scripts/release-audit.mjs <tarball>` exits 0 |
| 8 | Zero-leak audit, history | A search of `git log --all -p` for the same patterns returns nothing; `git log --all --format='%an <%ae>'` shows only identities intended to be public |
| 9 | Acceptance | Every acceptance check in Specs 01–05 has a passing test or a recorded manual result |
| 10 | Real-harness check (manual) | In one supported harness with a pack that sets `requireLandingVerdict`: an unverified `gh pr merge` is refused with a message naming `svega work land`; the same merge through `svega work land <id> --merge` after a verdict succeeds; a new session in a bare repository shows the nudge once; a session in a bootstrapped repository shows nothing |
| 11 | Docs | Both READMEs describe the same commands; every command in them exists in `svega help --all`; changelog has `[0.2.0]` with the release date |
| 12 | Version | `package.json`, `package-lock.json`, and changelog agree on `0.2.0` |
| 13 | Registry setup | Trusted publisher configured for `release.yml` and environment `npm` |
| 14 | Tag | `git tag -s v0.2.0 && git push origin v0.2.0` (maintainer action) |
| 15 | After publish | `npm view @sendatz/vega@0.2.0 dist.attestations` shows provenance; `npm install -g @sendatz/vega@0.2.0 && svega --version` prints `0.2.0` on a machine that never had the source |
| 16 | Source-host release | Release notes copied from the changelog section |

Steps 14–16 publish to the outside world and are performed by a maintainer, not by an agent.

## 8. Edge cases

| Case | Behavior |
| --- | --- |
| Rule enabled, repository has no remote | Default branch falls back to `main`, `master`, `trunk`; pushes cannot occur; `gh pr merge` blocks as unresolved |
| `gh` missing or unauthenticated during the hook | Resolution through the work store still works; otherwise block with the "could not identify" message |
| Agent chains `git fetch && gh pr merge 41` | Both segments tokenized; the merge segment is evaluated |
| `sh -c "gh pr merge 41"` | Detected through the nested-script path |
| Merge of a pull request into a non-protected branch | Allowed |
| Stacked pull request (base is another feature branch) | Allowed by the hook; `svega work land --mode stack` handles the stack |
| First push of a new protected-pattern branch (`release/1.0`) | Remote ref absent → every commit is new → requires a verdict for that patch; a maintainer creates release branches outside the agent |
| Verdict exists but head moved | `checkVerdictValidity` fails unless the patch ID carries; block names `svega work land` |
| Rule set by a project pack, org pack locks it off | Org value wins; `pack explain` shows origin |
| Session-start hook when the config directory is unreadable | Silent, exit 0 |
| Harness passes no stdin | Uses the process working directory |

## 9. Tests

- `src/core/guard-engine.test.ts` (or the existing guard test file): the table in §4.1, one case per row, plus wrappers and nesting.
- `src/core/landing-guard.test.ts`: each `LandingAction` → message; push cases; fail-closed on thrown error and on deadline.
- `src/core/policy-pack.test.ts`: validation, merge with locked governance, explain line.
- `src/adapters/adapters.test.ts`: installer writes `SessionStart` for exactly three harnesses; uninstall restores; `renderSessionStart` forms.
- `src/cli.test.ts`: hook end-to-end with a fixture ledger; `hook session-start` for each readiness level.

## 10. Acceptance checks

1. **Old packs load.** Every v0.1.0 pack fixture validates unchanged, and `ResolvedPolicySet.landing` is `undefined` for them.
2. **Rule validates.** A pack with `guard.requireLandingVerdict: { "enabled": true }` validates; `branches: []` and `enforce: "strict"` are rejected with the field path.
3. **Locked rule holds.** An org pack with `enabled: true, enforce: "locked"` and a project pack with `enabled: false` resolve to enabled, origin = the org pack.
4. **Unverified merge is blocked.** With the rule on and an empty ledger, piping a Claude Code PreToolUse payload for `gh pr merge 41` into `svega hook claude` exits 2, and stderr contains `landing/required` and either `svega work land` or `svega land check --pr 41`.
5. **Names the work item.** With a work item `w3` whose `pr` is 41, the message contains `svega work land w3`.
6. **Verified merge is allowed.** After a valid passing verdict for the current patch and with trunk impact `merge`, the same payload exits 0.
7. **Moved head is blocked.** After a further commit on the branch, the payload exits 2 again.
8. **Direct push is blocked.** `git push origin HEAD:main` with unverified commits exits 2; `git push origin feature-x` exits 0; `git push origin v1.2.0` exits 0.
9. **Evasions are caught.** Each of `sudo gh pr merge 41`, `sh -c "gh pr merge 41"`, `true && gh pr merge 41`, `gh -R <this repo> pr merge 41`, and `gh api repos/<this repo>/pulls/41/merge -X PUT` exits 2.
10. **Fail closed.** With a corrupt `verdicts.json`, the payload exits 2 with `Could not verify landing evidence`.
11. **No overhead when off.** With no pack setting the rule, a hook run for `gh pr merge 41` makes no Git call beyond those of v0.1.0 (asserted with an injected executor) and exits 0.
12. **Vega's own landing is not blocked.** A payload for `svega work land w3 --merge` exits 0.
13. **Every harness form.** The blocked result for `cursor` is JSON with `"permission":"deny"`; for `gemini`, JSON with `"decision":"deny"`; for `claude` and `codex`, stderr text and exit 2.
14. **No skill required.** Check 4 passes in a home directory with no Vega skill installed, only the hook.
15. **Installer scope.** After `svega init --harness all` in a temporary home, a `SessionStart` entry exists in the Claude Code, Codex, and Gemini configuration files and in no other harness's file; each file parses as JSON; no key outside §5.2 was added.
16. **Uninstall restores.** With a pre-existing user `SessionStart` entry, install then uninstall leaves that file byte-identical to the original.
17. **Nudge only when bare.** `svega hook session-start claude` prints the JSON with the exact line in a bare repository and prints nothing in a bootstrapped one; for `gemini` the silent form is `{}`. Exit code is 0 in every case.
18. **Nudge never fails or writes.** With an unreadable config directory, outside a Git repository, and with `SVEGA_SESSION_NUDGE=off`: empty (or `{}`) stdout, empty stderr, exit 0. Directory listings of config and cache are unchanged after any run.
19. **Nudge is fast.** Median wall time over 20 runs in the sample repository is under 300 ms on the CI runner; a run with an artificially stalled readiness call returns the silent form within 2.5 s.
20. **Release workflow guards.** A dry run with tag `v0.2.1` against `package.json` version `0.2.0` fails at the version step. `release-audit.mjs` fails on a fixture tarball containing a home-directory path and passes on the real tarball.
21. **Published artifact equals tested artifact.** The SHA-256 of the tarball uploaded by `build` equals the one `publish` passes to `npm publish` (logged in both jobs).
22. **Gate.** `npm run check` passes; `.dependency-cruiser.cjs` is unchanged.

## 11. Sources for the harness audit

- Claude Code hooks reference: https://code.claude.com/docs/en/hooks
- Codex hooks: https://developers.openai.com/codex/hooks
- Gemini CLI hooks reference and writing guide: https://geminicli.com/docs/hooks/reference/ , https://geminicli.com/docs/hooks/writing-hooks
- Cursor hooks and reports of undelivered session-start context: https://cursor.com/docs/hooks.md , https://forum.cursor.com/t/sessionstart-hook-additional-context-is-never-injected-into-agents-initial-system-context/158452
- Windsurf Cascade hooks: https://docs.windsurf.com/windsurf/cascade/hooks
- npm trusted publishing: https://docs.npmjs.com/trusted-publishers
