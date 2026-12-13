import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import type { ImportBinding } from './architecture-bindings.js';
import type { ImportSource } from './architecture-export-identity.js';
import { collectStaticImport } from './architecture-static-imports.js';

interface Call {
  specifier: string;
  node: ts.Node;
  bindings: ImportBinding[];
  wholeFile: boolean;
}

function collect(text: string, targetOf: (specifier: string) => string | undefined = (specifier) => `src/${specifier}.ts`): {
  statements: readonly ts.Statement[];
  imports: Map<string, ImportSource>;
  calls: Call[];
} {
  const sourceFile = ts.createSourceFile('sample.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = new Map<string, ImportSource>();
  const calls: Call[] = [];
  for (const statement of sourceFile.statements) {
    collectStaticImport(sourceFile, statement, imports, (specifier, node, bindings, wholeFile) => {
      calls.push({ specifier, node, bindings, wholeFile });
      return targetOf(specifier);
    });
  }
  return { statements: sourceFile.statements, imports, calls };
}

function summary(calls: readonly Call[]): unknown[] {
  return calls.map(({ specifier, bindings, wholeFile }) => ({
    specifier,
    wholeFile,
    bindings: bindings.map(({ imported, local, typeOnly }) => ({ imported, local, typeOnly })),
  }));
}

test('maps default and named aliases to their resolved target', () => {
  const { statements, imports, calls } = collect("import main, { original as alias, plain } from 'dep';");

  assert.deepEqual(summary(calls), [{ specifier: 'dep', wholeFile: false, bindings: [
    { imported: 'default', local: 'main', typeOnly: false },
    { imported: 'original', local: 'alias', typeOnly: false },
    { imported: 'plain', local: 'plain', typeOnly: false },
  ] }]);
  assert.equal(calls[0]?.node, statements[0]);
  assert.deepEqual([...imports], [
    ['main', { target: 'src/dep.ts', imported: 'default' }],
    ['alias', { target: 'src/dep.ts', imported: 'original' }],
    ['plain', { target: 'src/dep.ts', imported: 'plain' }],
  ]);
});

test('marks statement-level and specifier-level type-only bindings', () => {
  const { calls } = collect([
    "import type Main from 'a';",
    "import type { One } from 'b';",
    "import { type Two, three } from 'c';",
  ].join('\n'));

  assert.deepEqual(summary(calls), [
    { specifier: 'a', wholeFile: false, bindings: [{ imported: 'default', local: 'Main', typeOnly: true }] },
    { specifier: 'b', wholeFile: false, bindings: [{ imported: 'One', local: 'One', typeOnly: true }] },
    { specifier: 'c', wholeFile: false, bindings: [
      { imported: 'Two', local: 'Two', typeOnly: true },
      { imported: 'three', local: 'three', typeOnly: false },
    ] },
  ]);
});

test('treats side effect and namespace imports as whole-file', () => {
  const { imports, calls } = collect("import 'effect';\nimport * as all from 'space';\nimport main, * as rest from 'both';");

  assert.deepEqual(summary(calls), [
    { specifier: 'effect', wholeFile: true, bindings: [] },
    { specifier: 'space', wholeFile: true, bindings: [] },
    { specifier: 'both', wholeFile: true, bindings: [{ imported: 'default', local: 'main', typeOnly: false }] },
  ]);
  assert.deepEqual([...imports], [['main', { target: 'src/both.ts', imported: 'default' }]]);
});

test('records an external import-equals as a whole-file dependency with no binding', () => {
  const { statements, imports, calls } = collect("import legacy = require('old');");

  assert.deepEqual(summary(calls), [{ specifier: 'old', wholeFile: true, bindings: [] }]);
  assert.equal(calls[0]?.node, statements[0]);
  assert.equal(imports.size, 0);
});

test('keeps the local map unchanged for an unresolved target', () => {
  const { imports, calls } = collect(
    "import { kept } from 'known';\nimport { kept, lost } from 'missing';",
    (specifier) => specifier === 'missing' ? undefined : `src/${specifier}.ts`,
  );

  assert.deepEqual(calls.map((call) => call.specifier), ['known', 'missing']);
  assert.deepEqual([...imports], [['kept', { target: 'src/known.ts', imported: 'kept' }]]);
});

test('calls the dependency callback in statement order and ignores other statements', () => {
  const { statements, imports, calls } = collect([
    'import Inner = Outer.Inner;',
    "import first from 'first';",
    "export { named } from 'reexport';",
    "export * from 'star';",
    "const lazy = require('lazy');",
    "import second = require('second');",
    "import('dynamic');",
    'export default first;',
    "import { third } from 'third';",
  ].join('\n'));

  assert.deepEqual(calls.map((call) => call.specifier), ['first', 'second', 'third']);
  assert.deepEqual(calls.map((call) => statements.indexOf(call.node as ts.Statement)), [1, 5, 8]);
  assert.deepEqual([...imports.keys()], ['first', 'third']);
});

test('marks only type-only bindings in the resolved import map', () => {
  const { imports, calls } = collect([
    "import type Main from 'a';",
    "import type { original as clauseAlias } from 'b';",
    "import { type Inline as inlineAlias, value } from 'c';",
    "import { plain as normalAlias } from 'd';",
    "import type { Lost } from 'missing';",
  ].join('\n'), (specifier) => specifier === 'missing' ? undefined : `src/${specifier}.ts`);

  assert.deepEqual([...imports], [
    ['Main', { target: 'src/a.ts', imported: 'default', typeOnly: true }],
    ['clauseAlias', { target: 'src/b.ts', imported: 'original', typeOnly: true }],
    ['inlineAlias', { target: 'src/c.ts', imported: 'Inline', typeOnly: true }],
    ['value', { target: 'src/c.ts', imported: 'value' }],
    ['normalAlias', { target: 'src/d.ts', imported: 'plain' }],
  ]);
  assert.deepEqual(calls.map(({ specifier, wholeFile }) => [specifier, wholeFile]), [
    ['a', false], ['b', false], ['c', false], ['d', false], ['missing', false],
  ]);
});
