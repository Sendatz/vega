# Architecture analysis contributor guide

This guide describes the TypeScript and JavaScript architecture analysis in [`src/core/`](../../src/core/). You can use it through library functions or the standalone `svega audit-architecture` command. The command compares two committed snapshots with an external policy. It does not run as part of `svega check` and does not edit files.

It is separate from the layer rules for this repository. Those live in [`.dependency-cruiser.cjs`](../../.dependency-cruiser.cjs) and are described in the [contributing guide](../../CONTRIBUTING.md#architecture).

## Snapshot flow

A snapshot is a map from a repository-relative path with `/` separators to the text of that file. The analysis reads only this map and never reads the files from disk or from Git.

1. [`collectSnapshotFacts`](../../src/core/architecture-facts.ts) keeps paths ending in `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` or `.cjs`, then sorts them.
2. It parses each file and records exports, imports, dependencies, function shapes and state candidates.
3. The [snapshot resolver](../../src/core/snapshot-resolver.ts) resolves relative specifiers against the paths in the map. Package names and path aliases create no dependency. A relative specifier that matches no source file also creates none, but it can produce an [`unresolved-import` proposal](#combined-proposals).
4. The caller passes these facts to the analyses it needs.

| Module | What it produces |
| --- | --- |
| [`architecture-policy.ts`](../../src/core/architecture-policy.ts) | A validated policy of modules, allowed dependencies and retired exports |
| [`architecture-edge.ts`](../../src/core/architecture-edge.ts) | A finding for a dependency that the policy does not allow |
| [`architecture-retired.ts`](../../src/core/architecture-retired.ts) | A lookup that matches an import to a retired export, following re-exports |
| [`architecture-references.ts`](../../src/core/architecture-references.ts) | Proposals for exports that nothing in the snapshot imports |
| [`architecture-duplicates.ts`](../../src/core/architecture-duplicates.ts) | Proposals for function bodies with the same shape |
| [`architecture-state.ts`](../../src/core/architecture-state.ts) | Proposals for lifecycle booleans that can contradict each other |
| [`architecture-dependency.ts`](../../src/core/architecture-dependency.ts) | Resolved dependencies, and proposals for relative modules missing from the snapshot |
| [`architecture-proposals.ts`](../../src/core/architecture-proposals.ts) | The four kinds of proposal above in one list |
| [`architecture-module-summary.ts`](../../src/core/architecture-module-summary.ts) | File, export and dependency totals for each module |
| [`architecture-report.ts`](../../src/core/architecture-report.ts) | One report assembled from results the caller supplies |
| [`architecture-comparison.ts`](../../src/core/architecture-comparison.ts) | A result that compares a head report with a base report |

## Reading from Git

The core analysis works on an in-memory map. The standalone runner reads committed files from Git and passes each map to `analyzeArchitectureSnapshot`.

The command follows this call chain.

1. [`auditArchitecture`](../../src/cli-main.ts) reads and validates the external policy JSON, finds the Git worktree for `--cwd`, and calls [`runArchitectureAudit`](../../src/runners/architecture.ts).
2. `runArchitectureAudit` uses [`resolveArchitectureCommit`](../../src/runners/architecture-revision.ts) to resolve `--base` and `--head` to full commit IDs. It calls [`readArchitectureSources`](../../src/runners/architecture-sources.ts) for each commit.
3. `readArchitectureSources` uses [`listArchitectureBlobs`](../../src/runners/architecture-tree.ts) to list committed regular files and executables with one of the extensions above. It skips symlinks and submodules. [`readArchitectureBatch`](../../src/runners/architecture-cat-file.ts) reads the listed objects with `git cat-file --batch`, and [`decodeArchitectureBatch`](../../src/runners/architecture-batch.ts) returns a map from repository-relative paths to UTF-8 text.
4. [`analyzeArchitectureSnapshot`](../../src/core/architecture-audit.ts) analyzes each map. [`compareArchitectureReports`](../../src/core/architecture-comparison.ts) marks findings already present in the base as grandfathered and returns the comparison report.

The Git reader uses committed objects. It does not read uncommitted file contents or modify the worktree. The policy contains declarative module boundaries and retired exports. It is not a command trust approval, and the report does not turn on unattended enforcement.

## Run a standalone audit

From a Vega checkout, build the CLI first. The following example creates a temporary Git repository and policy under the SVEGA cache, outside that repository. Its first commit has no dependency violations. Its second commit adds a forbidden import.

`--head` defaults to `HEAD` when you omit it. The example passes both commit IDs to make the compared snapshots explicit.

```sh
(
set -eu

VEGA_CLI="$(pwd)/dist/cli.js"
SCRATCH_ROOT="${SVEGA_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/svega}/scratch"
mkdir -p "$SCRATCH_ROOT"
SCRATCH_ROOT="$(CDPATH= cd -- "$SCRATCH_ROOT" && pwd -P)"
AUDIT_ROOT=
cleanup() {
  if [ -n "$AUDIT_ROOT" ]; then
    node -e 'require("node:fs").rmSync(process.argv[1], { recursive: true, force: true })' "$AUDIT_ROOT" && [ ! -e "$AUDIT_ROOT" ]
  fi
}
trap 'cleanup || exit 1' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
AUDIT_ROOT="$(mktemp -d "$SCRATCH_ROOT/architecture-audit.XXXXXX")" || { AUDIT_ROOT=; exit 1; }
readonly AUDIT_ROOT
REPO="$AUDIT_ROOT/repo"
POLICY="$AUDIT_ROOT/policy.json"
mkdir -p "$REPO/ui" "$REPO/db"
git -C "$REPO" init -q

cat > "$POLICY" <<'JSON'
{
  "modules": [
    { "id": "ui", "root": "ui", "allow": [] },
    { "id": "db", "root": "db", "allow": [] }
  ],
  "retired": []
}
JSON

printf 'export const value = 1;\n' > "$REPO/ui/view.ts"
printf 'export const value = 2;\n' > "$REPO/db/query.ts"
git -C "$REPO" add ui db
git -C "$REPO" -c user.name=Example -c user.email=example@localhost -c commit.gpgsign=false commit -qm 'Add clean snapshot'
BASE="$(git -C "$REPO" rev-parse HEAD)"

printf "import '../db/query.js';\nexport const value = 1;\n" > "$REPO/ui/view.ts"
git -C "$REPO" add ui/view.ts
git -C "$REPO" -c user.name=Example -c user.email=example@localhost -c commit.gpgsign=false commit -qm 'Add forbidden dependency'
VIOLATION="$(git -C "$REPO" rev-parse HEAD)"

BEFORE="$(git -C "$REPO" status --short)"
set +e
node "$VEGA_CLI" audit-architecture --cwd "$REPO" --policy "$POLICY" --base "$BASE" --head "$BASE" --json
CLEAN_EXIT=$?
node "$VEGA_CLI" audit-architecture --cwd "$REPO" --policy "$POLICY" --base "$BASE" --head "$VIOLATION" --json
VIOLATION_EXIT=$?
node "$VEGA_CLI" audit-architecture --cwd "$REPO" --policy "$POLICY" --base missing-revision --head "$VIOLATION" --json
INVALID_EXIT=$?
set -e
AFTER="$(git -C "$REPO" status --short)"
printf 'exit codes: clean=%s violation=%s invalid=%s\n' "$CLEAN_EXIT" "$VIOLATION_EXIT" "$INVALID_EXIT"
printf 'worktree status: before=%s after=%s\n' "${BEFORE:-clean}" "${AFTER:-clean}"
)
```

The clean comparison reports `status: "pass"` and exits with code 0. The second comparison reports `status: "fail"` with an introduced finding and exits with code 1. The invalid revision prints an error to stderr and exits with code 1. Both worktree status values are `clean`; the command reads the selected commits and makes no automatic edits. A failing standalone audit is a report result. It does not block `svega check` or run automatically in a harness.

## Deterministic ordering

The same snapshot and policy give the same order.

- Source paths are sorted before parsing, so the order of entries in the input map does not matter.
- The report sorts findings, proposals and migration edits by file, line and column. File names compare by code unit, so `src/B.ts` comes before `src/a.ts`. Entries at the same location keep the order the caller gave them.
- Module summaries keep the order of the policy. Each `dependsOn` list is sorted.

## Findings and proposals

A finding is a policy violation with a rule ID. A proposal is advice that needs human judgment, such as an export that looks unused but belongs to a public package API.

The standalone command prints these results. No hook invokes the command, and `svega check` does not report them.

Findings carry an `introduced` flag that a caller could use to decide what blocks. `buildArchitectureReport` sets it to `true` on every finding. [`ratchetFindings`](../../src/core/architecture-ratchet.ts) compares head findings with base findings and sets it to `false` for those already present in the base. Matching uses the rule ID, file and message, counts repeats and ignores line numbers.

## Combined proposals

[`collectArchitectureProposals`](../../src/core/architecture-proposals.ts) takes the collected facts and returns unreferenced exports, then duplicate functions, then state candidates, then unresolved imports. `buildArchitectureReport` does not call it, so pass its result as `proposals`. The report then sorts them by location, which replaces the grouping by kind.

An `unresolved-import` proposal names a relative specifier that matches no source file in the snapshot, even when an uncommitted file would satisfy it. It covers specifiers with no extension or with one of the source extensions above. Other suffixes, such as `./data.json` or `./user.service`, and specifiers containing `?` or `#` give no proposal. The proposal adds no dependency or finding and does not change the exit code.

## Report comparison

[`compareArchitectureReports`](../../src/core/architecture-comparison.ts) takes a base commit ID, a head commit ID, a base report and a head report. It passes both sets of findings to `ratchetFindings` and returns these values.

- `findings` holds the head findings with `introduced` set by the comparison.
- `blocking` holds the findings where `introduced` is `true`.
- `status` is `fail` when `blocking` has entries and `pass` otherwise. Proposals do not change it.
- `modules`, `proposals`, `migrationPreview` and `sourceFiles` come from the head report.
- `baseSha` and `headSha` are the IDs you passed in. The function does not read or verify them.

The library caller decides what to do with a `fail` status. The CLI exits with code 1 when `blocking` has entries.

## Type-only limits

[`suppliesReplacement`](../../src/core/architecture-export-origins.ts) checks whether a module supplies a replacement name from exactly one origin. A caller can ask for a runtime value or for a type.

A request for a runtime value rejects cases such as these.

- A name the module declares directly with `export interface` or `export type Name = ...`, when the module does not also export a value under that name
- A named or default type-only import that resolves to a file in the snapshot and that the module exports by name, as in `export { Name }`

It also rejects an export that is itself marked `type`, even when the origin declares a class. Removing the marker gives an ordinary export, which is accepted.

```ts
// shapes.ts
export class Circle {}

// index.ts, using one of these lines
export type { Circle } from './shapes'; // rejected
export { type Circle } from './shapes'; // rejected
export { Circle } from './shapes';      // accepted
```

A star re-export written as `export type * from` is also skipped when a runtime value is requested. In the same example, `export * from './shapes';` supplies `Circle` as a runtime value and `export type * from './shapes';` does not.

Re-export syntax alone does not prove that a runtime value is available. The analysis follows a resolved name towards its origin, so what the origin declares matters. These two names share one ordinary re-export.

```ts
// shapes.ts
export interface Shape {}
export class Circle {}

// index.ts
export { Shape, Circle } from './shapes';
```

A request for a runtime value from `index.ts` rejects `Shape` and accepts `Circle`.

The analysis is not a type checker, and it has limits around default exports and namespaces. An accepted name does not prove that a runtime value exists, so compile the changed code before relying on it.

A type-only import still creates a dependency, so it can produce a forbidden edge finding and it counts as a reference to an export.

## In-memory example

The module `core` allows no dependencies, and one of its files imports from `ui`.

```js
import { forbiddenEdge } from './dist/core/architecture-edge.js';
import { collectSnapshotFacts } from './dist/core/architecture-facts.js';
import { parseArchitecturePolicy } from './dist/core/architecture-policy.js';
import { buildArchitectureReport } from './dist/core/architecture-report.js';

const policy = parseArchitecturePolicy({
  modules: [
    { id: 'core', root: 'src/core', allow: [] },
    { id: 'ui', root: 'src/ui', allow: ['core'] },
  ],
  retired: [],
});

const facts = collectSnapshotFacts(new Map([
  ['src/ui/view.ts', 'export const title = "Home";'],
  ['src/core/page.ts', 'import { title } from "../ui/view.js";\nexport const heading = title;'],
]));

const findings = [...facts.values()]
  .flatMap((file) => file.dependencies)
  .map((dependency) => forbiddenEdge(policy, dependency))
  .filter((finding) => finding !== undefined);

const report = buildArchitectureReport({
  findings,
  proposals: [],
  modules: [],
  migrationPreview: [],
  sourceFiles: facts.size,
});

process.stdout.write(`${report.findings[0].file} ${report.findings[0].message}\n`);
```

To run it, use `npm run build` and then pass the block on standard input to `node --input-type=module` from the repository root. It prints this line.

```text
src/core/page.ts Module "core" must not depend on module "ui" (imports "../ui/view.js").
```

## Run the focused tests

Each analysis module and Git reader has a test file beside it. From the repository root, build and run the architecture tests.

```sh
npm run build
node --test "dist/core/architecture-*.test.js" "dist/runners/architecture-*.test.js"
```

To run a few areas only, name the compiled test files.

```sh
node --test dist/core/architecture-facts.test.js dist/core/architecture-export-origins.test.js dist/core/architecture-report.test.js
```

Run `npm run check` before opening a pull request.
