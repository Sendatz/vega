# Architecture analysis contributor guide

This guide describes the TypeScript and JavaScript architecture analysis in [`src/core/`](../../src/core/). It is a set of library functions covered by tests. There is no public architecture CLI and nothing edits files automatically yet.

It is separate from the layer rules for this repository. Those live in [`.dependency-cruiser.cjs`](../../.dependency-cruiser.cjs) and are described in the [contributing guide](../../CONTRIBUTING.md#architecture).

## Snapshot flow

A snapshot is a map from a repository-relative path with `/` separators to the text of that file. The analysis reads only this map and never reads the files from disk or from Git.

1. [`collectSnapshotFacts`](../../src/core/architecture-facts.ts) keeps paths ending in `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` or `.cjs`, then sorts them.
2. It parses each file and records exports, imports, dependencies, function shapes and state candidates.
3. The [snapshot resolver](../../src/core/snapshot-resolver.ts) resolves relative specifiers against the paths in the map. Package names and path aliases create no dependency.
4. The caller passes these facts to the analyses it needs. No single function in the repository runs all of them.

| Module | What it produces |
| --- | --- |
| [`architecture-policy.ts`](../../src/core/architecture-policy.ts) | A validated policy of modules, allowed dependencies and retired exports |
| [`architecture-edge.ts`](../../src/core/architecture-edge.ts) | A finding for a dependency that the policy does not allow |
| [`architecture-retired.ts`](../../src/core/architecture-retired.ts) | A lookup that matches an import to a retired export, following re-exports |
| [`architecture-references.ts`](../../src/core/architecture-references.ts) | Proposals for exports that nothing in the snapshot imports |
| [`architecture-duplicates.ts`](../../src/core/architecture-duplicates.ts) | Proposals for function bodies with the same shape |
| [`architecture-state.ts`](../../src/core/architecture-state.ts) | Proposals for lifecycle booleans that can contradict each other |
| [`architecture-module-summary.ts`](../../src/core/architecture-module-summary.ts) | File, export and dependency totals for each module |
| [`architecture-report.ts`](../../src/core/architecture-report.ts) | One report assembled from results the caller supplies |

The report has a `migrationPreview` field and findings have an `architecture/retired-import` rule ID. No production function builds either a migration edit or a retired import finding.

## Deterministic ordering

The same snapshot and policy give the same order.

- Source paths are sorted before parsing, so the order of entries in the input map does not matter.
- The report sorts findings, proposals and migration edits by file, line and column. File names compare by code unit, so `src/B.ts` comes before `src/a.ts`. Entries at the same location keep the order the caller gave them.
- Module summaries keep the order of the policy. Each `dependsOn` list is sorted.

## Findings and proposals

A finding is a policy violation with a rule ID. A proposal is advice that needs human judgment, such as an export that looks unused but belongs to a public package API.

Neither kind blocks a change. No command or hook calls this analysis, so `svega check` does not report these results.

Findings carry an `introduced` flag that a caller could use to decide what blocks. `buildArchitectureReport` sets it to `true` on every finding. [`ratchetFindings`](../../src/core/architecture-ratchet.ts) compares head findings with base findings and sets it to `false` for those already present in the base. Matching uses the rule ID, file and message, counts repeats and ignores line numbers.

## Type-only limits

[`suppliesReplacement`](../../src/core/architecture-export-origins.ts) checks whether a module supplies a replacement name from exactly one origin. A caller can ask for a runtime value or for a type.

A request for a runtime value rejects these forms.

- A name declared with `export interface` or `export type Name = ...`, unless the file also exports a value with that name
- A name that a file imports with `import type` or an inline `type` modifier and then exports

It still accepts these forms, although none of them supplies a runtime value through that export.

- `export type { name } from './module'` and `export { type name } from './module'`
- `export type * from './module'` and `export type * as ns from './module'`
- A local `export type { name }`, unless `name` comes from a type-only import
- A local `export { Shape }` where `Shape` is only an interface or type alias
- `export default interface Shape {}` and `export default Shape` where `Shape` is a type

Do not treat an accepted runtime replacement as proof that the value exists. Compile the result before relying on it.

Other analyses do not separate types from values. A type-only import creates a dependency, so it can produce a forbidden edge finding, and it counts as a reference to an export.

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

Each analysis module has a test file beside it. From the repository root, build and run the architecture tests.

```sh
npm run build
node --test "dist/core/architecture-*.test.js"
```

To run a few areas only, name the compiled test files.

```sh
node --test dist/core/architecture-facts.test.js dist/core/architecture-export-origins.test.js dist/core/architecture-report.test.js
```

Run `npm run check` before opening a pull request.
