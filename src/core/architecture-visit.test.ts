import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import type { FunctionShape } from './architecture-function-shape.js';
import type { ArchitectureProposal } from './architecture-state.js';
import { visitArchitecture } from './architecture-visit.js';

interface Dependency {
  readonly specifier: string;
  readonly node: ts.Node;
  readonly bindings: number;
  readonly wholeFile: boolean;
}

const body = 'const a = input + 1; const b = a * 2; const c = b - 3; const d = c / 4; const e = d + a + b + c; return e + d + c + b + a;';

const source = [
  "import ignored from './static.js';",
  "import legacy = require('./equals.js');",
  "export * from './star.js';",
  "wrap(require('./outer'), () => import('./inner'));",
  "require('');",
  "let typed: import('./types.js').Shape;",
  'require(variable);',
  `function longNamed(input: number) { ${body} }`,
  'function short(input: number) { return input; }',
  'interface Request {',
  '  isLoading: boolean;',
  '  isLoaded: boolean;',
  '}',
].join('\n');

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
}

function nodesWithin(root: ts.Node): ts.Node[] {
  const nodes: ts.Node[] = [root];
  ts.forEachChild(root, (child) => { nodes.push(...nodesWithin(child)); });
  return nodes;
}

function collect(sourceFile: ts.SourceFile) {
  const functions: FunctionShape[] = [];
  const stateCandidates: ArchitectureProposal[] = [];
  const dependencies: Dependency[] = [];
  visitArchitecture(sourceFile, { functions, stateCandidates }, (specifier, node, bindings, wholeFile) => {
    dependencies.push({ specifier, node, bindings: bindings.length, wholeFile });
    return undefined;
  });
  return { functions, stateCandidates, dependencies };
}

test('dynamic dependencies are reported once each, in preorder, with their own node', () => {
  const sourceFile = parse('src/subject.ts', source);
  const { dependencies } = collect(sourceFile);

  assert.deepEqual(dependencies.map((entry) => entry.specifier), ['./outer', './inner', '', './types.js']);
  const expected = nodesWithin(sourceFile).filter((node) => (ts.isCallExpression(node)
    && /^(?:require|import)\('/.test(node.getText(sourceFile))) || ts.isImportTypeNode(node));
  assert.equal(expected.length, dependencies.length);
  dependencies.forEach((entry, index) => {
    assert.equal(entry.node, expected[index]);
    assert.equal(entry.bindings, 0);
    assert.equal(entry.wholeFile, true);
  });
});

test('long functions and lifecycle booleans are recorded with their position and file', () => {
  const { functions, stateCandidates } = collect(parse('src/subject.ts', source));

  assert.deepEqual(functions.map(({ file, name, line, column }) => ({ file, name, line, column })), [
    { file: 'src/subject.ts', name: 'longNamed', line: 8, column: 1 },
  ]);
  assert.deepEqual(stateCandidates.map(({ kind, file, line, column }) => ({ kind, file, line, column })), [
    { kind: 'invalid-state-candidate', file: 'src/subject.ts', line: 10, column: 1 },
  ]);
});

test('entries already collected are kept and new ones follow them', () => {
  const functions: FunctionShape[] = [];
  const stateCandidates: ArchitectureProposal[] = [];
  const facts = { functions, stateCandidates };
  visitArchitecture(parse('src/first.ts', source), facts, () => undefined);
  visitArchitecture(parse('src/second.ts', source), facts, () => undefined);

  assert.deepEqual(functions.map((entry) => entry.file), ['src/first.ts', 'src/second.ts']);
  assert.deepEqual(stateCandidates.map((entry) => entry.file), ['src/first.ts', 'src/second.ts']);
});
