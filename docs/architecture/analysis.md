# Architecture analysis contributor guide

This guide describes the TypeScript and JavaScript architecture analysis in [`src/core/`](../../src/core/). It is a set of library functions covered by tests, plus readers in [`src/runners/`](../../src/runners/) that load a snapshot from Git. There is no public architecture CLI and nothing edits files automatically yet.

It is separate from the layer rules for this repository. Those live in [`.dependency-cruiser.cjs`](../../.dependency-cruiser.cjs) and are described in the [contributing guide](../../CONTRIBUTING.md#architecture).

## Snapshot flow

A snapshot is a map from a repository-relative path with `/` separators to the text of that file. The analysis reads only this map and never reads the files from disk or from Git.

1. [`collectSnapshotFacts`](../../src/core/architecture-facts.ts) keeps paths ending in `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` or `.cjs`, then sorts them.
2. It parses each file and records exports, imports, dependencies, function shapes and state candidates.
3. The [snapshot resolver](../../src/core/snapshot-resolver.ts) resolves relative specifiers against the paths in the map. Package names and path aliases create no dependency.
4. The caller passes these facts to the analyses it needs.

| Module | What it produces |
| --- | --- |
| [`architecture-policy.ts`](../../src/core/architecture-policy.ts) | A validated policy of modules, allowed dependencies and retired exports |
| [`architecture-edge.ts`](../../src/core/architecture-edge.ts) | A finding for a dependency that the policy does not allow |
| [`architecture-retired.ts`](../../src/core/architecture-retired.ts) | A lookup that matches an import to a retired export, following re-exports |
| [`architecture-references.ts`](../../src/core/architecture-references.ts) | Proposals for exports that nothing in the snapshot imports |
| [`architecture-duplicates.ts`](../../src/core/architecture-duplicates.ts) | Proposals for function bodies with the same shape |
| [`architecture-state.ts`](../../src/core/architecture-state.ts) | Proposals for lifecycle booleans that can contradict each other |
| [`architecture-proposals.ts`](../../src/core/architecture-proposals.ts) | The three kinds of proposal above in one list |
| [`architecture-module-summary.ts`](../../src/core/architecture-module-summary.ts) | File, export and dependency totals for each module |
| [`architecture-report.ts`](../../src/core/architecture-report.ts) | One report assembled from results the caller supplies |
| [`architecture-comparison.ts`](../../src/core/architecture-comparison.ts) | A result that compares a head report with a base report |

## Reading from Git

The analysis works on the in-memory map. The Git readers are separate from it, and nothing connects them to `collectSnapshotFacts` yet.

A caller reads a snapshot in this order.

1. [`resolveArchitectureCommit`](../../src/runners/architecture-revision.ts) takes a repository path and a revision, such as a branch, tag or short ID. It returns the full ID of the commit, and throws when the revision does not resolve to one.
2. [`listArchitectureBlobs`](../../src/runners/architecture-tree.ts) takes the repository path and that commit ID. It lists the path and object ID of each committed regular file, executable or not, that has one of the extensions above. Symlinks and submodules are left out. It does not read file contents.
3. [`readArchitectureBatch`](../../src/runners/architecture-cat-file.ts) takes the repository path and the listed object IDs. It runs `git cat-file --batch` and returns the output as bytes.
4. [`decodeArchitectureBatch`](../../src/runners/architecture-batch.ts) takes the list from step 2 and those bytes. It returns the map from path to UTF-8 text, and throws when the output does not match the list. It does not run Git.

## Deterministic ordering

The same snapshot and policy give the same order.

- Source paths are sorted before parsing, so the order of entries in the input map does not matter.
- The report sorts findings, proposals and migration edits by file, line and column. File names compare by code unit, so `src/B.ts` comes before `src/a.ts`. Entries at the same location keep the order the caller gave them.
- Module summaries keep the order of the policy. Each `dependsOn` list is sorted.

## Findings and proposals

A finding is a policy violation with a rule ID. A proposal is advice that needs human judgment, such as an export that looks unused but belongs to a public package API.

No command or hook calls this analysis, so it does not block a change today and `svega check` does not report these results.

Findings carry an `introduced` flag that a caller could use to decide what blocks. `buildArchitectureReport` sets it to `true` on every finding. [`ratchetFindings`](../../src/core/architecture-ratchet.ts) compares head findings with base findings and sets it to `false` for those already present in the base. Matching uses the rule ID, file and message, counts repeats and ignores line numbers.

## Combined proposals

[`collectArchitectureProposals`](../../src/core/architecture-proposals.ts) takes the collected facts and returns unreferenced exports, then duplicate functions, then state candidates. `buildArchitectureReport` does not call it, so pass its result as `proposals`. The report then sorts them by location, which replaces the grouping by kind.

## Report comparison

[`compareArchitectureReports`](../../src/core/architecture-comparison.ts) takes a base commit ID, a head commit ID, a base report and a head report. It passes both sets of findings to `ratchetFindings` and returns these values.

- `findings` holds the head findings with `introduced` set by the comparison.
- `blocking` holds the findings where `introduced` is `true`.
- `status` is `fail` when `blocking` has entries and `pass` otherwise. Proposals do not change it.
- `modules`, `proposals`, `migrationPreview` and `sourceFiles` come from the head report.
- `baseSha` and `headSha` are the IDs you passed in. The function does not read or verify them.

The caller decides what to do with a `fail` status.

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
