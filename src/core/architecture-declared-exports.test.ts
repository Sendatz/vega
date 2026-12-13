import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { collectDeclaredExports } from './architecture-declared-exports.js';

type Call = Parameters<Parameters<typeof collectDeclaredExports>[1]>;

function parse(source: string): ts.SourceFile {
  return ts.createSourceFile('subject.ts', source, ts.ScriptTarget.Latest, true);
}

function collect(statements: readonly ts.Statement[]): Call[] {
  const calls: Call[] = [];
  for (const statement of statements) collectDeclaredExports(statement, (...call) => calls.push(call));
  return calls;
}

function assertCalls(actual: readonly Call[], expected: readonly Call[]): void {
  assert.deepEqual(actual.map((call) => [call[0], call.length, call[3]]), expected.map((call) => [call[0], call.length, call[3]]));
  actual.forEach((call, index) => {
    assert.equal(call[1], expected[index]?.[1], `node of ${call[0]}`);
    assert.equal(call[2], undefined);
  });
}

function identifier(root: ts.Node, text: string): ts.Identifier {
  const find = (node: ts.Node): ts.Identifier | undefined =>
    ts.isIdentifier(node) && node.text === text ? node : ts.forEachChild(node, find);
  const found = find(root);
  assert.ok(found !== undefined, text);
  return found;
}

test('named declarations report their identifiers in source order', () => {
  const source = parse([
    'export function run() {}',
    'export class Holder {}',
    'export interface Shape {}',
    'export type Alias = string;',
    'export enum Kind { a }',
    'export namespace Space { export const inner = 1; }',
  ].join('\n'));
  const names = ['run', 'Holder', 'Shape', 'Alias', 'Kind', 'Space'];
  const calls = collect(source.statements);
  assertCalls(calls, names.map((name, index): Call => {
    const statement = source.statements[index];
    assert.ok(statement !== undefined);
    return [name, identifier(statement, name)];
  }));
  assert.deepEqual(calls.map((call) => call[1].getStart()), names.map((name) => source.text.indexOf(name)));
});

test('variables report every destructured identifier and skip array holes', () => {
  const source = parse('export const { first, key: second, ...third } = input, [, fourth, , fifth] = list;\nexport let sixth = 1;');
  const names = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];
  const calls = collect(source.statements);
  assertCalls(calls, names.map((name): Call => [name, identifier(source, name)]));
  assert.deepEqual(calls.map((call) => call[1].getStart()), names.map((name) => source.text.indexOf(name)));
});

test('default declarations report the statement and any local name', () => {
  const cases: readonly (readonly [string, string | undefined])[] = [
    ['export default function run() {}', 'run'],
    ['export default class Holder {}', 'Holder'],
    ['export default function () {}', undefined],
    ['export default class {}', undefined],
    ['export default interface Shape {}', 'Shape'],
    ['const Shape = 1;\nexport default interface Shape {}', undefined],
  ];
  for (const [text, local] of cases) {
    const source = parse(text);
    const statement = source.statements.at(-1);
    assert.ok(statement !== undefined);
    const calls = collect([statement]);
    assertCalls(calls, [['default', statement, undefined, local]]);
    assert.equal(calls[0]?.[1].getStart(), text.indexOf('export default'), text);
  }
});
