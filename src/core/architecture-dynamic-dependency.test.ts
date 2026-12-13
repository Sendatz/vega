import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { dynamicDependency } from './architecture-dynamic-dependency.js';

function specifiers(source: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const specifier = dynamicDependency(node);
    if (specifier !== undefined) found.push(specifier);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('subject.ts', source, ts.ScriptTarget.Latest, true));
  return found;
}

test('literal import and require calls are dependencies wherever they are nested', () => {
  assert.deepEqual(specifiers("function load() { return wrap(async () => await import('./a.js'), require('./b')); }"), ['./a.js', './b']);
});

test('an import call may carry options', () => {
  assert.deepEqual(specifiers("import('./data.json', { with: { type: 'json' } });"), ['./data.json']);
});

test('a no-substitution template is a literal specifier', () => {
  assert.deepEqual(specifiers('require(`./template`); import(`./other`);'), ['./template', './other']);
});

test('an empty specifier is returned as written', () => {
  assert.deepEqual(specifiers("require(''); import('');"), ['', '']);
});

test('import types and typeof import are dependencies', () => {
  assert.deepEqual(specifiers("let a: import('./types').A; let b: typeof import('./module'); let c: Box<import('./nested').C<import('./inner').D>>;"),
    ['./types', './module', './nested', './inner']);
});

test('mixed forms are reported once each in source order', () => {
  assert.deepEqual(specifiers("require('./x'); let t: import('./y').T; import('./x', { with: { from: require('./z') } });"),
    ['./x', './y', './x', './z']);
});

test('non-literal arguments are not dependencies', () => {
  for (const source of ['require(name);', "import('./' + name);", 'import(`./${name}`);', 'require(`./${name}`);', 'let a: import(Name).T;']) {
    assert.deepEqual(specifiers(source), [], source);
  }
});

test('calls with the wrong argument count are not dependencies', () => {
  for (const source of ['require();', "require('./a', './b');", 'import();', "import('./a', {}, {});"]) {
    assert.deepEqual(specifiers(source), [], source);
  }
});

test('member calls, static imports and ordinary identifiers are not dependencies', () => {
  for (const source of [
    "module.require('./a'); require.resolve('./a'); loader.import('./a');",
    "load('./a'); new require('./a');",
    "import a from './a'; import './b'; export * from './c'; import d = require('./d');",
    "const require = 1; const name = './a'; name;",
  ]) {
    assert.deepEqual(specifiers(source), [], source);
  }
});

test('a shadowed require still counts because no scope is inferred', () => {
  assert.deepEqual(specifiers("function f(require: (id: string) => void) { require('./a'); }"), ['./a']);
});
