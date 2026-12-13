import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import { importBindings } from './architecture-bindings.js';
import { createDependencyRecorder, type Dependency } from './architecture-dependency.js';
import { collectExportDeclaration } from './architecture-reexports.js';
import { createSnapshotResolver } from './snapshot-resolver.js';

const file = 'src/app/main.ts';
const text = [
  '// leading comment',
  '/* block',
  '   comment */',
  "import { first, type Second as Alias } from './dep.js';",
  "  /** doc */ import external from 'external';",
  "import { gone } from './missing.js';",
  "  export * from '../shared.js';",
  "import { first as again } from './dep.js';",
].join('\n');

function record(): {
  statements: readonly ts.Statement[];
  sourceFile: ts.SourceFile;
  dependencies: Dependency[];
  addDependency: ReturnType<typeof createDependencyRecorder>;
  calls: [string, string][];
} {
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const resolve = createSnapshotResolver(new Set([file, 'src/app/dep.ts', 'src/shared.ts']));
  const calls: [string, string][] = [];
  const dependencies: Dependency[] = [];
  const addDependency = createDependencyRecorder(sourceFile, (from, specifier) => {
    calls.push([from, specifier]);
    return resolve(from, specifier);
  }, dependencies);
  return { statements: sourceFile.statements, sourceFile, dependencies, addDependency, calls };
}

test('records resolved dependencies in call order with one-based statement locations', () => {
  const { statements, sourceFile, dependencies, addDependency, calls } = record();
  const targets: (string | undefined)[] = [];
  const passed: Dependency['bindings'][] = [];
  for (const statement of statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const { bindings, wholeFile } = importBindings(sourceFile, statement.importClause, false);
      passed.push(bindings);
      targets.push(addDependency(statement.moduleSpecifier.text, statement, bindings, wholeFile));
    } else if (ts.isExportDeclaration(statement)) {
      collectExportDeclaration(
        sourceFile,
        statement,
        { bindings: new Map(), imports: new Map(), stars: [] },
        () => assert.fail('a star re-export adds no export'),
        (...args) => {
          const target = addDependency(...args);
          targets.push(target);
          return target;
        },
      );
    }
  }

  assert.deepEqual(targets, ['src/app/dep.ts', undefined, undefined, 'src/shared.ts', 'src/app/dep.ts']);
  assert.deepEqual(calls, ['./dep.js', 'external', './missing.js', '../shared.js', './dep.js'].map((specifier) => [file, specifier]));
  assert.deepEqual(dependencies.map(({ bindings, ...dependency }) => dependency), [
    { file, specifier: './dep.js', target: 'src/app/dep.ts', line: 4, column: 1, wholeFile: false },
    { file, specifier: '../shared.js', target: 'src/shared.ts', line: 7, column: 3, wholeFile: true },
    { file, specifier: './dep.js', target: 'src/app/dep.ts', line: 8, column: 1, wholeFile: false },
  ]);
  assert.equal(dependencies[0]?.bindings, passed[0]);
  assert.deepEqual(dependencies[0]?.bindings.map(({ imported, local, typeOnly }) => [imported, local, typeOnly]), [
    ['first', 'first', false],
    ['Second', 'Alias', true],
  ]);
  assert.deepEqual(dependencies[1]?.bindings, []);
  assert.equal(dependencies[2]?.bindings, passed[3]);
});

test('keeps duplicate records when the same statement is recorded twice', () => {
  const { statements, dependencies, addDependency } = record();
  const [statement] = statements;
  assert.ok(statement !== undefined);
  addDependency('./dep.js', statement, [], false);
  addDependency('./dep.js', statement, [], false);
  assert.equal(dependencies.length, 2);
  assert.deepEqual(dependencies[0], dependencies[1]);
});
