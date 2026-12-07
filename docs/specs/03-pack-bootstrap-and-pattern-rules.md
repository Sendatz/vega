# Spec 03 — `svega pack bootstrap`, `svega pack promote`, and the verify surface (PR 4)

Status: implementation-ready. Target: `@sendatz/vega` 0.2.0. Baseline: v0.1.0 source tree.

## 1. Problem and outcome

A fresh repository has no Policy Pack, so `svega check` runs only built-in checks and reports a pass that proves little. Writing a pack by hand takes an interview and JSON authoring that most users never do.

`svega pack bootstrap` reads what the repository already declares (scripts, CI, configs, PR template, ownership files, agent instructions) and proposes a project pack. It writes nothing by default. `--apply` writes, validates, pins, trusts, and baselines the pack in one step. `svega pack promote` turns that pack into a shareable team or org bundle.

The one human decision is `--apply`. Everything before it is a read.

## 2. Depends on Wave 1 (PRs 2–3)

| Contract | Used for |
| --- | --- |
| `src/core/readiness.ts`: `ReadinessLevel = 'bare' \| 'bootstrapped' \| 'governed'` | `--apply` must move a `bare` repo to `bootstrapped`. |
| Check status `skip` | A proposed check whose tool is missing reports `skip`, not `pass`. |
| `skills/svega/playbooks/setup.md` | Consumes `instructionCandidates` and the verify-surface handoff. |
| `pack init --scope project` refuses a pack without `match` | Bootstrap never calls `scaffoldPolicyPack`; it builds its own manifest with `match.repos` set. |
| Trust and SHA errors name the fixing command | Reused verbatim for failure messages. |

If Wave 1 is not merged, the readiness assertions in §15 item 7 are replaced by `svega pack explain` output containing the pack ID.

## 3. CLI surface

```
svega pack bootstrap [--apply] [--include <id,...>] [--exclude <id,...>]
                     [--id <pack-id>] [--no-baseline] [--no-mine] [--json]
svega pack promote <id> --to <team|org> [--out <dir-or-tgz>] [--id <new-id>]
                     [--match-org <org>] [--match-repo <org/name> ...]
                     [--keep-executables] [--json]
```

- `pack` usage string and options in the `commands` table gain both actions.
- `updatesConfig` returns `true` for `pack bootstrap --apply` so it runs under the existing `cli-config` lock. `pack bootstrap` without `--apply` and `pack promote` take no config lock.
- Every invocation ends with one `next:` line.

## 4. Scanner: `src/core/pack-bootstrap.ts` (layer 2)

### 4.1 Purity contract

The module reads files under the worktree root with `node:fs` and returns data. It does not spawn processes, does not call Git, does not read the network, and does not write.

Enforced two ways:

1. New `.dependency-cruiser.cjs` rule `bootstrap-scanner-no-exec`: from `^src/core/pack-bootstrap\.ts$`, forbid `^(node:)?child_process$` and `^src/core/git\.ts$`.
2. Unit test that scans a fixture containing a `package.json` whose every script writes a sentinel file, then asserts the sentinel is absent.

Git-derived inputs (repository identity, mined mistake classes) are computed by the caller and passed in.

### 4.2 Entry point

```ts
export interface BootstrapInput {
  readonly worktreeRoot: string;
  readonly repo: { readonly org?: string; readonly name: string };
  readonly existing?: PolicyPackManifest;
  readonly applied?: BootstrapState;
  readonly mined?: readonly MistakeClass[];
  readonly pstackEnabled: boolean;
  readonly packId?: string;
}

export function scanRepository(input: BootstrapInput): BootstrapProposal;
export function buildBootstrapManifest(
  proposal: BootstrapProposal, selection: BootstrapSelection,
): { readonly manifest: PolicyPackManifest; readonly state: BootstrapState; readonly written: readonly string[] };
export function formatBootstrapText(proposal: BootstrapProposal, selection: BootstrapSelection): string;
```

`scanRepository` is synchronous and total: a malformed input file becomes a `warnings` entry, never an exception.

### 4.3 Read limits

- Only regular files inside `worktreeRoot`. A symlink is followed only if its real path stays inside the root; otherwise it is skipped with a warning.
- Maximum 1 MiB per file, 50 workflow files, 2,000 characters per line considered (longer lines are skipped).
- JSON is parsed with `JSON.parse`. `tsconfig.json` and ESLint configs are detected by presence only; their contents are not evaluated.
- YAML is not parsed with a library (the package keeps zero new runtime dependencies). `run:` extraction is line-based (§4.5).

### 4.4 Inputs and what each produces

| Input | Produces |
| --- | --- |
| `package.json` `scripts.{lint,typecheck,test,build,dev,start}`, `bin` | Check and test candidates; verify-surface evidence |
| Lockfile, then `packageManager` field (reuse `detectPackageManager` from `core/stack-detector.ts`) | Command prefix: `npm run`, `pnpm run`, `yarn run`, `bun run` |
| `.github/workflows/*.yml`, `*.yaml` `run:` lines | Confidence boost for scripts CI already runs; review-tier candidates for simple commands not backed by a script |
| `tsconfig.json`, ESLint config files, Playwright config files | Parser choice, built-in overlap detection, `web` surface evidence |
| `Makefile` targets `lint`, `typecheck`, `check`, `test`, `build` | Same roles as scripts, used only when no script fills the role |
| `.github/PULL_REQUEST_TEMPLATE.md`, `PULL_REQUEST_TEMPLATE.md`, `docs/PULL_REQUEST_TEMPLATE.md` checkbox lines | Advisory `reviewCriteria` |
| `CODEOWNERS` (root, `.github/`, `docs/`), `migrations`, `db/migrations`, `prisma/migrations`, `.github/workflows` | Non-locked `guard.protectedPaths` candidates |
| `AGENTS.md`, `CLAUDE.md`, and other files returned by `discoverRepoConventions` | `instructionCandidates` (never compiled into rules) |
| `mined` (from `mineMistakeClasses`) | Review-tier rule candidates via `applyEvolvedRulesToPack` |

The Playwright and dependency-cruiser config name lists currently live in `src/runners/`. Core may not import runners, so move both constants to `src/core/stack-detector.ts` and re-import them from the runners.

### 4.5 Mapping rules

**Scripts.** Only the six fixed script names are read, so a hostile script *name* can never reach a command line.

| Script | Proposal |
| --- | --- |
| `lint` | `checks[]` `{ id: "lint", command: "<pm> run lint", parser: "exit-code", ratchetMode: "baseline-fingerprint" }`. Upgraded to `parser: "eslint-json"`, `ratchetMode: "diff-lines"`, command `<pm> run lint -- --format json` only when the script body is one `eslint` invocation with no shell operator and no `-f`/`--format`. |
| `typecheck` | `checks[]` `{ id: "typecheck", parser: "tsc", ratchetMode: "baseline-fingerprint" }` unless the built-in TypeScript check already covers it (root `tsconfig.json` and script body is `tsc --noEmit` with no `-p`/`-b`). Then the item is reported with disposition `covered-by-builtin` and not written. |
| `test` | `tests.unit` `{ command: "<pm> test" }`. Skipped when the body is the npm placeholder (`echo "Error: no test specified" && exit 1`). |
| `build` | `checks[]` `{ id: "build", parser: "exit-code", ratchetMode: "baseline-fingerprint" }` only when a CI `run:` line also runs it. Otherwise recorded as surface evidence only. |
| `dev`, `start`, `bin` | Verify surface (§6). |

Rules that apply to every script:

- A script whose body contains the token `svega` is skipped (it would recurse into the gate).
- `exit-code` checks always use `baseline-fingerprint`. The `exit-code` parser reports its one finding at file `.`, line 1, so `diff-lines` and `diff-files` would filter it out and the check could never fail.
- `required` is `true` when CI runs the same script, otherwise omitted.

**Workflow `run:` lines.** For each line matching `^\s*(-\s+)?run:\s*(.*)$`:

- A value of `|`, `>`, `|-`, `>-`, `|+`, `>+` starts a block; following lines with greater indentation are its commands, one per line.
- Any other value is one command, with surrounding quotes removed.

A command confirms a script when it equals `<pm> run <name>`, `<pm> <name>`, `npm test`, or `make <target>`. A command with no backing script becomes a review-tier check candidate only if it matches `^[A-Za-z0-9_@./:=-]+( [A-Za-z0-9_@./:=-]+)*$` and its first word is not in the deny list (`sudo`, `curl`, `wget`, `ssh`, `git`, `gh`, `npm publish`, `docker`, `terraform`, `kubectl`, `aws`, `gcloud`, `az`). Everything else, including any command containing `${{`, is counted in `warnings` as skipped.

**PR template.** Each line matching `^\s*[-*]\s+\[[ xX]\]\s+(.+)$` becomes `{ id: "pr-<slug>", title, description, severity: "advisory", enforce: "default" }`. Title is the checkbox text with Markdown links reduced to their text, control characters removed, truncated to 120 characters. Maximum 20 criteria. Duplicate slugs get a numeric suffix.

**Protected paths.** Emitted only for paths that exist. All use `enforce: "default"`.

| Path | Tier | Reason text |
| --- | --- | --- |
| `.github/workflows` | auto | CI definitions change what every later change is checked against. |
| The `CODEOWNERS` file | auto | Ownership rules decide who reviews; change them deliberately. |
| `migrations`, `db/migrations`, `prisma/migrations` | review | Applied migrations are append-only. |

Migration directories are review tier because a protected path blocks every write beneath it, including a new migration file. The preview says so. `suggestedCommand` for all three is `svega pack explain`.

**Instruction candidates.** From each convention file, outside fenced code blocks, lines matching `\b(never|do not|don't|must not)\b` (case-insensitive):

```ts
export interface InstructionCandidate {
  readonly sourceFile: string;
  readonly line: number;
  readonly text: string;
  readonly suggestedKind: 'blocked-command' | 'protected-path' | 'review-criterion' | 'unknown';
}
```

`suggestedKind` is a hint: a backtick span whose first word is an executable name suggests `blocked-command`; a backtick span containing `/` or a file extension suggests `protected-path`; otherwise `review-criterion`. Text is truncated to 300 characters; maximum 40 candidates.

Candidates are output only. They are never written to the pack and never turned into a regular expression by the scanner. The `setup.md` playbook has the agent read each one, confirm the rule with the user, and add it with `svega pack test-guard` evidence.

**Mined classes.** `cli.ts` calls `mineMistakeClasses` (Git plumbing only: `git log`, `git diff-tree --name-only`) unless `--no-mine`, and passes the result in. Each class becomes a review-tier item whose value is that class's `suggestedRule`. On apply, selected classes go through the existing `applyEvolvedRulesToPack`.

## 5. Proposal data model

```ts
export type ProposalTier = 'auto' | 'review';
export type ProposalDisposition = 'new' | 'kept' | 'declined' | 'covered-by-builtin';

interface ProposalBase {
  readonly id: string;
  readonly sourceFile: string;
  readonly line?: number;
  readonly reason: string;
  readonly tier: ProposalTier;
  readonly disposition: ProposalDisposition;
  readonly executes: boolean;
}

export type ProposalItem =
  | ProposalBase & { readonly kind: 'check'; readonly value: CustomCheckDefinition }
  | ProposalBase & { readonly kind: 'test'; readonly mode: string; readonly value: TestModeSpec }
  | ProposalBase & { readonly kind: 'protected-path'; readonly value: ProtectedPathRule }
  | ProposalBase & { readonly kind: 'review-criterion'; readonly value: ReviewCriterion }
  | ProposalBase & { readonly kind: 'verify-surface'; readonly value: VerifySurface }
  | ProposalBase & { readonly kind: 'skill'; readonly value: SkillExtensionDefinition }
  | ProposalBase & { readonly kind: 'mined-rule'; readonly value: MistakeClass };

export interface BootstrapProposal {
  readonly version: 1;
  readonly packId: string;
  readonly repo: { readonly org?: string; readonly name: string; readonly matchRepos: readonly string[] };
  readonly packageManager?: PackageManager;
  readonly items: readonly ProposalItem[];
  readonly instructionCandidates: readonly InstructionCandidate[];
  readonly warnings: readonly string[];
}

export interface BootstrapSelection {
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}

export interface BootstrapState {
  readonly version: 1;
  readonly packId: string;
  readonly applied: Readonly<Record<string, { readonly appliedAt: string }>>;
}
```

Rules:

- Every item carries `sourceFile` (repository-relative, forward slashes) and `reason` (one sentence). Mined items use `sourceFile: "git-history"`.
- Item IDs are `<kind>:<key>`, for example `check:lint`, `test:unit`, `protected-path:ci-workflows`, `review-criterion:pr-tests-added`, `verify-surface:web`.
- `executes` is `true` for `check`, `test`, and a `verify-surface` with a launch or smoke command. The preview groups these under a heading that says they will run.
- Items are sorted by kind, then ID, so output is byte-stable for a given repository state.

**Pack identity.**

- `packId` defaults to `<org>-<name>`, lowercased, characters outside `[a-z0-9-]` replaced by `-`, repeated `-` collapsed, trimmed, maximum 64 characters. Without an org it is `<name>`. `--id` overrides it and must match `^[a-z0-9][a-z0-9-]{0,63}$`.
- `matchRepos` is `["<org>/<name>"]`, or `["<name>"]` when no remote exists. It is never empty. `buildBootstrapManifest` throws if it would be.
- Manifest header: `{ version: 1, id, name: "<org>/<name> project policy", scope: "project", match: { repos } }`.

## 6. Verify surface

### 6.1 Schema addition (`src/types.ts`, `src/core/policy-pack.ts`)

```ts
export type VerifySurfaceKind = 'web' | 'api' | 'cli' | 'library';

export interface VerifySurface {
  readonly kind: VerifySurfaceKind;
  readonly launch?: string;
  readonly smoke?: string;
  readonly skill?: string;
}

export interface VerifyPackConfig {
  readonly config?: string;
  readonly command?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly surfaces?: readonly VerifySurface[];
}
```

Validator: add `surfaces: arrayOf(object({ kind: oneOf(...) }, { launch: nonEmpty, smoke: nonEmpty, skill: nonEmpty }))` to the `verify` entry of `capabilityFields`. Merge: later layers replace by `kind`. `pack explain` lists each surface.

Backwards compatibility: v0.1.x validates `verify` without an additional-field list, so it ignores `surfaces` and still loads the pack.

### 6.2 Detection

Evaluated in this order; every matching surface is proposed, and the first is primary.

| Kind | Evidence | `launch` | `smoke` |
| --- | --- | --- | --- |
| `web` | `dev` or `start` script and a dependency in {`next`, `vite`, `react-scripts`, `@sveltejs/kit`, `nuxt`, `astro`, `@angular/core`, `@remix-run/dev`}, or a Playwright config | `<pm> run dev` (else `start`) | `GET /` |
| `api` | `start` or `dev` script and a dependency in {`express`, `fastify`, `@nestjs/core`, `koa`, `hono`, `@hapi/hapi`}, and no `web` match | `<pm> run start` (else `dev`) | `GET /` (review tier) |
| `cli` | `bin` (string or object) | `node ./<first bin path>` | `node ./<first bin path> --help` |
| `library` | `main`, `module`, `exports`, or `types`, and no match above | none | `<pm> test` |

A Playwright config additionally proposes `verify.config` with the config path.

### 6.3 Handoff

- With `pstackEnabled`: text output adds `handoff: /create-verification-skill for the <kind> surface (launch: <launch>)`. When that skill has produced a skill directory, the user re-runs `svega pack bootstrap --apply --include skill:verify-<kind>`; the scanner detects the directory through `discoverRepoSkills` and proposes `skills[] { id: "verify-<kind>", path, stage: "any", description }` plus `surfaces[].skill`. The verifier playbook loads that skill.
- Without it: the surface's `launch` and `smoke` are the whole record. The verifier playbook runs the launch command and exercises the smoke path.

Vega never launches a surface during bootstrap.

## 7. Dry run (default)

`svega pack bootstrap` prints the proposal and exits 0. It creates and modifies no file or directory in the worktree, the config directory, or the cache directory. Implementation note: resolve repository identity with read-only Git calls and do not call any helper that runs `ensureDir`.

Text output (shape):

```
Proposed project pack acme-widgets for acme/widgets
  will be written to ~/.config/svega/packs/acme-widgets/svega-pack.json

Will run on `svega check` once applied
  + check:lint        npm run lint            package.json: scripts.lint, also run by ci.yml
  + test:unit         npm test                package.json: scripts.test
Guards
  + protected-path:ci-workflows   .github/workflows   CI definitions change what every later change is checked against.
Review criteria (advisory)
  + review-criterion:pr-tests-added   "Tests added"   .github/PULL_REQUEST_TEMPLATE.md:7
Verify surface
  + verify-surface:cli   launch: node ./bin/widgets   smoke: node ./bin/widgets --help
Needs your decision (add with --include <id>)
  ? protected-path:migrations   migrations   blocks every write under it, including new migrations
For the agent (not written to the pack)
  AGENTS.md:14  Never edit generated files under `src/gen/`.   [protected-path]
Skipped: 3 workflow commands (expressions or shell operators)

next: svega pack bootstrap --apply
```

Markers: `+` new and selected, `?` review tier and not selected, `=` kept (already in the pack), `-` declined earlier. `--json` prints `{ proposal, selection, manifest, packDir }`.

## 8. `--apply`

### 8.1 Selection

Written items = `auto`-tier items with disposition `new`, plus IDs in `--include`, minus IDs in `--exclude`. An unknown ID in either flag is an error that lists valid IDs.

### 8.2 Transaction

All steps run under the `cli-config` lock. `packDir` is `<configDir>/packs/<packId>`.

| Step | Action | Undo on later failure |
| --- | --- | --- |
| 0 | Preconditions: inside a Git worktree; `packDir` resolves outside every worktree of this repository; no registration with this ID points at a different source; an existing manifest at `packDir` parses and has the same `id`. | none needed |
| 1 | Read current bytes of the manifest (if any), `packs.json`, `trust.json`, and the bootstrap state file into memory. | none needed |
| 2 | Build the manifest (§9 merge when one exists). Validate it in memory with `assertPolicyPackCapabilities`. | none needed |
| 3 | New pack: write to `<configDir>/packs/.staging-<packId>-<pid>/`, run `validatePolicyPack` on it, then rename to `packDir`. Existing pack: `validatePolicyPack` on a staged copy, then replace only `svega-pack.json` with `writeJsonAtomic`. Other files in `packDir` are untouched. | Remove the new directory, or restore the previous manifest bytes |
| 4 | `sha256 = computeDirectorySha256(packDir)`. Upsert `{ id, source: packDir, scope: "project", sha256, addedAt }` in `packs.json`. | Restore previous `packs.json` bytes |
| 5 | `addTrustedSource(store, packDir)`; save `trust.json`. | Restore previous `trust.json` bytes |
| 6 | Write `<configDir>/bootstrap/<packId>.json` (`BootstrapState`). | Restore or remove |
| 7 | Verify: resolve the registration offline and confirm the repository's merged policy lists the pack. | Run all undo steps |

The order makes every crash prefix safe: after step 3 the pack is unregistered and inert; after step 4 it is pinned but its commands are refused as untrusted; there is no state that is trusted but unpinned.

### 8.3 Baseline seed (after commit)

Unless `--no-baseline`, run the same routine as `svega baseline --update` for `HEAD`. Extract that routine from the `baseline` handler in `cli.ts` into one function used by both. This is the first moment a proposed command runs.

- Seeded: exit 0, `baseline: seeded (<n> fingerprints)`.
- No commits yet: exit 0, `baseline: skipped (no commit)`.
- Failed: exit 1, message `Pack applied. Baseline failed: <error>`, `next: svega baseline --update`. The pack stays applied.

Re-running `--apply` with nothing new to write seeds the baseline if `HEAD` has none.

### 8.4 Result

`--json` prints `{ applied: true, packId, packDir, sha256, written: [ids], baseline: "seeded" | "skipped" | "failed" }`. Text ends with `next: svega check`.

## 9. Idempotent re-run

Inputs: the existing manifest at `packDir` and `BootstrapState`.

| Situation | Disposition | Effect on apply |
| --- | --- | --- |
| Key present in manifest | `kept` | Existing entry stays byte-for-byte, even when the new proposal differs. The preview shows `=` and notes `differs from proposal` when it does. |
| Key absent, recorded in `BootstrapState.applied` | `declined` | Not written. The user removed it. `--include <id>` restores it. |
| Key absent, not recorded | `new` | Written if selected. |

Keys: `checks[].id`, `tests.<mode>`, `guard.protectedPaths[].id`, `reviewCriteria[].id`, `verify.surfaces[].kind`, `skills[].id`.

Additive guarantees:

- Unknown or user-added manifest fields and entries are preserved. Arrays keep existing order; new entries append.
- `match`, `scope`, `name`, `extends`, `policyPreset`, and every `enforce` value are never changed on re-run.
- If `match.repos` exists and lacks the current repository, bootstrap stops with an error naming the file, because the pack belongs to something else.
- Two consecutive `--apply` runs on an unchanged repository leave `svega-pack.json` and the pin byte-identical. The second prints `Nothing to add.`

## 10. Security model

Threat: a repository you did not write. Its files are attacker-controlled text.

| Risk | Control |
| --- | --- |
| Preview runs repository code | The scanner has no process-spawn import (rule `bootstrap-scanner-no-exec`). `cli.ts` runs only `git rev-parse`, `git config --get remote.origin.url`, `git log --format`, and `git diff-tree --name-only` during preview. None produce patch output, so `diff.external` and textconv drivers are not invoked. No package-manager command runs. |
| Command injection through file content | Script names are six constants. Makefile targets are five constants. CI-derived commands must match a metacharacter-free grammar, are review tier, and are shown verbatim before they can be included. |
| Path traversal through pack ID | ID is restricted to `[a-z0-9-]`; `packDir` is asserted to be a direct child of `<configDir>/packs`. |
| Reading outside the repository | Symlinks leaving the root are skipped. |
| Resource exhaustion | File, count, and line-length caps (§4.3). All regular expressions are linear. |
| Prompt injection through prose | Instruction candidates are never written to the pack. PR-template criteria are `advisory`, `default`, truncated, and shown in the preview. Their text has the same standing as the repository's own instruction files. |
| Silent privilege gain | Only `--apply` adds a trusted source. Nothing else in Vega calls bootstrap apply: not `svega init`, not the SessionStart hook, not `svega status`. |
| Writes inside the worktree | `packDir`, staging, state, and baseline all live under the config or cache directory; step 0 asserts it. |

Why `--apply` is the trust boundary: after it, `svega check` runs the proposed commands without another prompt, because they come from a pinned pack at a trusted source. Those commands invoke scripts the repository defines. `--apply` is the user stating "I accept running this repository's lint and test scripts." The preview lists exactly those commands under "Will run", and `--apply` prints them again before the baseline seed.

Agent use: the `setup.md` playbook shows the preview and asks the user before running `--apply`. The CLI cannot tell a person from an agent, so the flag is the record of intent.

Out of scope: the pin covers the pack, not the repository's scripts. If `scripts.lint` later changes, the pack still runs it, exactly as CI would.

## 11. `svega pack promote`

### 11.1 Transform: `src/core/pack-promote.ts` (layer 2, pure)

```ts
export interface PromoteOptions {
  readonly to: 'team' | 'org';
  readonly id?: string;
  readonly org?: string;
  readonly matchOrgs: readonly string[];
  readonly matchRepos: readonly string[];
  readonly keepExecutables: boolean;
}

export function promotePolicyPack(manifest: PolicyPackManifest, options: PromoteOptions): {
  readonly manifest: PolicyPackManifest;
  readonly dropped: readonly string[];
  readonly warnings: readonly string[];
};
```

| Field | `--to team` | `--to org` |
| --- | --- | --- |
| `scope` | `team` | `org` |
| `id` | `--id`, else `<id>-team` | `--id`, else `<id>-org` |
| `match` | Keeps `match.repos`, adds each `--match-repo`. `--match-org` replaces `repos` with `orgs`. | `{ orgs: [<org>] }` from `--match-org`, else the org of the first `match.repos` entry. `repos` removed. |
| `checks`, `tests`, `verify` | Kept | Dropped unless `--keep-executables`; each dropped key is listed |
| `guard`, `reviewCriteria`, `skills`, `conventions`, `workflows` | Kept | Kept |
| `enforce` values | Unchanged | Unchanged |

Rules:

- The result must have a non-empty `match`. A pack with no selector matches every repository, so promote fails with `Promoted pack needs a match selector. Pass --match-org or --match-repo.`
- Any string value containing an absolute home-directory path (a macOS, Linux, or Windows user directory) fails the promote and names the field.
- Asset paths (`skills[].path`, `conventions[].path`, `verify.config`, `formalDir`) must be pack-relative and exist in the pack directory; otherwise promote fails and names the field.
- Org-wide executables are dropped by default because `npm run lint` is only meaningful in repositories that define it.

### 11.2 Command

1. Look up registration `<id>`. It must exist, be pinned, and resolve to a local directory. Verify the pin first; a mismatch fails with the existing SHA-256 message.
2. Copy the pack directory to a scratch directory under the cache, replace the manifest with the promoted one, and run `validatePolicyPack`.
3. Write the output:
   - `--out` ending in `.tgz`: `bundlePolicyPack(scratch, out)`, producing `<out>` and `<out>.sha256`.
   - `--out <dir>`: the directory must not exist or must be empty. The SHA is `computeDirectorySha256(dir)`.
   - Default: `<configDir>/exports/<new-id>.tgz`.
   - `--out` inside the current repository's worktree is refused.
4. Remove the scratch directory. The source pack, `packs.json`, and `trust.json` are not modified.

Output:

```
Promoted acme-widgets -> acme-widgets-team (team)
  match: repos acme/widgets
  bundle: ~/.config/svega/exports/acme-widgets-team.tgz
  sha256: 9f2c…

Share the bundle, then each teammate runs:
  svega pack add <path-or-url>/acme-widgets-team.tgz --sha256 9f2c… --scope team
  svega trust add-source <path-or-url>/acme-widgets-team.tgz
  svega pack explain

Left in the project pack: (nothing)
next: publish the bundle where your team can fetch it
```

For `--out <dir>` the install lines use the directory path. The printed hash is the full 64-character value.

## 12. Layer compliance

| File | Layer | Imports |
| --- | --- | --- |
| `src/types.ts` | 1 | none (adds `VerifySurface`, `VerifySurfaceKind`) |
| `src/core/pack-bootstrap.ts` | 2 | `../types.js`, `./stack-detector.js`, `./extensions.js`, `./evolve.js` (for `applyEvolvedRulesToPack`), `./policy-pack.js`, `node:fs`, `node:path` |
| `src/core/pack-promote.ts` | 2 | `../types.js`, `./policy-pack.js` |
| `src/core/stack-detector.ts` | 2 | gains the two config-name constants |
| `src/runners/verify.ts`, `src/runners/ts-js.ts` | 3 | import those constants from core |
| `src/cli.ts` | 5 | wires scanner, `mineMistakeClasses`, registry, trust, bundling, baseline |

No new runtime dependency. All existing depcruise rules stay green; one rule is added (§4.1).

## 13. Edge cases

| Case | Behavior |
| --- | --- |
| Not a Git repository | Error: `Run svega pack bootstrap inside a Git repository.` |
| No `origin` remote | `matchRepos` uses the repository name; warning that the match is name-only. |
| No `package.json` | Makefile, CI, and guard proposals only. |
| Malformed `package.json` | Warning; other inputs still scanned. |
| Workspaces monorepo | Root scripts only; warning lists workspace globs as not scanned. |
| Nothing detected | Proposal contains only the header; `--apply` still writes a matched pack so guards can be added. Exit 0. |
| Repository already matched by another project pack | Preview notes `already covered by <id>`; apply proceeds. |
| Registration with same ID, different source | Apply fails: `Pack <id> is registered from <source>. Use --id or svega pack remove <id>.` |
| Config directory inside the worktree | Apply fails with the existing "state must be outside the target repository" message. |
| Concurrent apply | Second process fails on the `cli-config` lock with the existing lock message. |
| Two hosts with the same `org/name` | Same pack ID and match. Documented limitation: matching ignores the host. |

## 14. Tests

- `src/core/pack-bootstrap.test.ts`: one fixture directory per mapping rule; sentinel no-execution test; symlink escape; size caps; idempotency table.
- `src/core/pack-promote.test.ts`: both targets; empty-match refusal; home-path refusal; executable dropping.
- `src/cli.test.ts`: dry run writes nothing; apply transaction and rollback; promote output.

## 15. Acceptance checks

Each is one automated test unless marked manual.

1. **No execution in preview.** Fixture scripts each write `SENTINEL`. After `svega pack bootstrap --json`, `SENTINEL` does not exist.
2. **Preview writes nothing.** Recursive listings with sizes and mtimes of the worktree, config directory, and cache directory are identical before and after `svega pack bootstrap`; `git status --porcelain` is empty.
3. **Provenance.** Every element of `proposal.items` has non-empty `sourceFile` and `reason`.
4. **Match is always set.** For fixtures with and without a remote, the applied manifest's `match.repos` has exactly one entry.
5. **No leak across repositories.** After `--apply` in repository A, `svega pack explain --json` in repository B (different org and name) does not list the pack.
6. **Applied state is coherent.** After `--apply`: `svega pack validate <packDir>` exits 0; `packs.json` has the ID with a 64-hex `sha256` equal to `computeDirectorySha256(packDir)`; `trust.json` `trustedSources` contains `packDir`; a baseline file exists for `HEAD`; `svega check` runs the proposed lint command (visible in `--json` output).
7. **Readiness moves.** `readiness.level` is `bare` before and `bootstrapped` after `--apply`.
8. **Rollback.** With `trust.json` made unwritable, `--apply` exits non-zero, `packs.json` bytes are unchanged, and `packDir` does not exist.
9. **Idempotent.** A second `--apply` leaves `svega-pack.json` and the registry entry byte-identical.
10. **User edits survive.** After the user changes `checks[lint].command` and deletes `test:unit`, a third `--apply` keeps the changed command and does not restore `test:unit`. `--include test:unit` restores it.
11. **Exit-code checks can fail.** With a baseline seeded on a passing tree, making the lint script exit 1 makes `svega check` exit non-zero.
12. **Instruction candidates stay out.** A fixture `AGENTS.md` containing ``Never run `rm -rf build/` `` yields one candidate, and the applied manifest has no `blockedCommands`.
13. **Hostile inputs.** A script named `lint; touch PWNED`, a workflow line `run: curl x | sh`, and a symlink to a file outside the root produce no item, no file `PWNED`, and one warning each.
14. **Surface detection.** Four fixtures yield `web`, `api`, `cli`, and `library` with the launch and smoke values in §6.2.
15. **Promote team.** The bundle's manifest has `scope: "team"` and the original `match.repos`; the `.sha256` file matches the printed hash; running the printed `pack add` and `trust add-source` lines in a clean config directory makes `pack explain` list the pack in a matching repository and not in a non-matching one.
16. **Promote org.** `match` equals `{ orgs: [org] }`, `checks` is absent, and stdout lists the dropped keys. Without a derivable org and without `--match-org`, exit is non-zero.
17. **Promote does not mutate.** Source `svega-pack.json`, `packs.json`, and `trust.json` bytes are unchanged after promote.
18. **Gate.** `npm run check` passes, including the new depcruise rule.

## 16. Addendum — Declarative `patternChecks` and 1-line `svega pack add-rule`

To make Lauren Tan's `encode-lessons-in-structure` instantaneous during interactive debugging (without authoring shell scripts or triggering Repository Trust friction), PR 4 adds trust-free in-process declarative pattern checks to Policy Packs.

### 16.1 Schema (`src/types.ts`, `src/core/policy-pack.ts`)

```ts
export interface PatternCheckDefinition {
  readonly id: string;
  readonly pattern: string;
  readonly isRegex?: boolean;
  readonly files?: string;
  readonly reason: string;
  readonly suggestedFix?: string;
  readonly ratchetMode?: RatchetMode;
  readonly enforce?: EnforcementLevel;
}
```

- Added as optional `patternChecks?: readonly PatternCheckDefinition[]` on `PolicyPackManifest` (stored under `guard.patternChecks` so v0.1.x manifests remain forward-compatible and unknown top-level keys are avoided!) and merged into `ResolvedPolicySet.patternChecks` following standard `enforce: 'default' | 'locked'` layer rules.
- Evaluated in-process inside `src/core/pattern-audit.ts` (layer 2, pure Node `node:fs` + `matchesPolicyPattern`, zero shell execution, zero Repository Trust requirement!).
- Default `ratchetMode` is `'diff-lines'` so newly added rules immediately catch regressions in touched lines without blocking legacy files.
- ReDoS / safety: invalid regexes fail `validatePolicyPack`; line scan is bounded per file (1 MiB cap) and skips binary files.

### 16.2 CLI: `svega pack add-rule`

```
svega pack add-rule <pack-id> --id <rule-id> --pattern <text> [--regex]
                    [--files <glob>] --reason <text> [--fix <hint>]
                    [--ratchet <diff-lines|diff-files|baseline-fingerprint>]
                    [--locked] [--json]
```

- Resolves registered local directory pack `<pack-id>` under the `cli-config` lock.
- Validates the new `PatternCheckDefinition` (rejecting duplicate IDs or invalid regexes).
- Appends to `guard.patternChecks` atomically, validates the updated manifest, and automatically refreshes the pack's SHA-256 pin in `packs.json` so the next `svega check` enforces the rule immediately.
- Acceptance check: adding `--id no-urlsearchparams --pattern URLSearchParams --files "*.js" --reason "Encodes spaces as +"` to a local pack immediately causes `svega check` to fail on a changed `.js` line containing `URLSearchParams`, with zero shell execution and without requiring `trust add-source` or manual `pack sync --force`.
