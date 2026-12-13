import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { functionShape, type FunctionShape } from './architecture-function-shape.js';

function parse(source: string): ts.SourceFile {
  return ts.createSourceFile('subject.ts', source, ts.ScriptTarget.Latest, true);
}

function shapes(source: string): FunctionShape[] {
  const sourceFile = parse(source);
  const found: FunctionShape[] = [];
  const visit = (node: ts.Node): void => {
    const shape = functionShape('src/subject.ts', sourceFile, node);
    if (shape !== undefined) found.push(shape);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function only(source: string): FunctionShape {
  const [shape, ...rest] = shapes(source);
  assert.ok(shape !== undefined, source);
  assert.equal(rest.length, 0, source);
  return shape;
}

function size(node: ts.Node): number {
  let count = 1;
  ts.forEachChild(node, (child) => { count += size(child); });
  return count;
}

const body = `{
  const total = items.reduce((sum, item) => sum + item.price * item.count, 0);
  const tax = total * rate;
  return { total, tax, due: total + tax + 5 };
}`;

test('a body one node below the threshold has no shape and a body at it does', () => {
  for (const [elements, nodes] of [['a, '.repeat(36), 39], ['a, '.repeat(37), 40]] as const) {
    const source = `function f() { [${elements}]; }`;
    const statement = parse(source).statements[0];
    assert.ok(statement !== undefined && ts.isFunctionDeclaration(statement) && statement.body !== undefined);
    assert.equal(size(statement.body), nodes);
    assert.equal(shapes(source).length, nodes >= 40 ? 1 : 0);
  }
});

test('named functions, methods, arrows and function expressions are shaped with their coordinates', () => {
  const cases = [
    { source: `\nexport function invoice(items, rate) ${body}`, name: 'invoice', line: 2, column: 1 },
    { source: `class Cart {\n  invoice(items, rate) ${body}\n}`, name: 'invoice', line: 2, column: 3 },
    { source: `class Cart {\n  'invoice'(items, rate) ${body}\n}`, name: 'invoice', line: 2, column: 3 },
    { source: `const invoice = (items, rate) => ${body};`, name: 'invoice', line: 1, column: 7 },
    { source: `const invoice = function (items, rate) ${body};`, name: 'invoice', line: 1, column: 7 },
  ];
  const expected = only(`function invoice(items, rate) ${body}`).hash;
  assert.match(expected, /^[0-9a-f]{16}$/);
  for (const { source, ...location } of cases) {
    assert.deepEqual(only(source), { file: 'src/subject.ts', ...location, hash: expected }, source);
  }
});

test('positional parameter renames and formatting keep the hash', () => {
  const original = only(`function invoice(items, rate) ${body}`).hash;
  const renamed = body.replace(/\bitems\b/g, 'lines').replace(/\brate\b/g, 'percent');
  assert.equal(only(`function other(lines, percent) ${renamed}`).hash, original);
  assert.equal(only(`function invoice(items, rate) ${body.replace(/\s+/g, ' ')}`).hash, original);
  assert.equal(only(`function invoice(items, rate) ${body.replace(/;\n/g, '; // note\n\n')}`).hash, original);
});

test('a changed numeric literal or swapped parameter order changes the hash', () => {
  const original = only(`function invoice(items, rate) ${body}`).hash;
  assert.notEqual(only(`function invoice(items, rate) ${body.replace('tax + 5', 'tax + 6')}`).hash, original);
  assert.notEqual(only(`function invoice(rate, items) ${body}`).hash, original);
});

test('the hash is syntactic, so renamed locals differ although behavior does not', () => {
  const original = only(`function invoice(items, rate) ${body}`).hash;
  const renamedLocal = body.replace(/\btax\b/g, 'duty').replace('{ total, duty,', '{ total, tax: duty,');
  assert.notEqual(only(`function invoice(items, rate) ${renamedLocal}`).hash, original);
});

test('bodyless and unsupported nodes have no shape', () => {
  const long = `items: { price: number; count: number }[], rate: number`;
  for (const source of [
    `declare function invoice(${long}): { total: number; tax: number; due: number };`,
    `abstract class Cart { abstract invoice(${long}): { total: number; tax: number; due: number }; }`,
    `interface Cart { invoice(${long}): { total: number; tax: number; due: number } }`,
    `export default function (items, rate) ${body}`,
    `class Cart { constructor(items, rate) ${body} }`,
    `class Cart { get invoice() ${body} }`,
    `class Cart { invoice = (items, rate) => ${body}; }`,
    `class Cart { [invoice](items, rate) ${body} }`,
    `register((items, rate) => ${body});`,
    `const { invoice } = (items, rate) => ${body};`,
  ]) assert.deepEqual(shapes(source), [], source);
});

function updateBody(statement: string): string {
  return `{
  let x = items.length;
  const total = items.reduce((sum, item) => sum + item.price * item.count, 0);
  ${statement};
  return { total, x, due: total + x * rate + 5 };
}`;
}

function updateHash(statement: string): string {
  return only(`function invoice(items, rate) ${updateBody(statement)}`).hash;
}

for (const [left, right] of [['-x', '!x'], ['++x', '--x'], ['x++', 'x--'], ['++x', 'x++'], ['--x', 'x--']] as const) {
  test(`${left} and ${right} have different hashes`, () => {
    assert.notEqual(updateHash(left), updateHash(right));
  });
}

test('positional parameter renames and formatting keep the hash of unary operations', () => {
  for (const statement of ['-rate', '!rate', '++rate', 'rate--']) {
    const original = updateHash(statement);
    const renamed = updateBody(statement).replace(/\bitems\b/g, 'lines').replace(/\brate\b/g, 'percent');
    assert.equal(only(`function other(lines, percent) ${renamed}`).hash, original, statement);
    const reformatted = updateBody(statement).replace(/\s+/g, ' ').replace(/; /g, '; /* note */ ');
    assert.equal(only(`function invoice(items, rate) ${reformatted}`).hash, original, statement);
  }
});

test('a numeric literal and a string literal with the same text have different hashes', () => {
  const hash = (literal: string): string =>
    only(`function invoice(items, rate) ${body.replace('tax + 5', `tax + ${literal}`)}`).hash;
  assert.notEqual(hash('1'), hash(`'1'`));
  assert.equal(hash(`'1'`), hash(`"1"`));
  assert.equal(hash('1'), hash('1.0'));
});

test('positional parameter renames keep the hash of numeric and string literals', () => {
  for (const literal of ['1', `'1'`]) {
    const changed = body.replace('tax + 5', `tax + ${literal}`);
    const renamed = changed.replace(/\bitems\b/g, 'lines').replace(/\brate\b/g, 'percent');
    assert.equal(
      only(`function other(lines, percent) ${renamed}`).hash,
      only(`function invoice(items, rate) ${changed}`).hash,
      literal,
    );
  }
});

function literalHash(literal: string): string {
  return only(`function invoice(items, rate) ${body.replace('tax + 5', `tax + ${literal}`)}`).hash;
}

test('different bigint literals have different hashes', () => {
  assert.notEqual(literalHash('1n'), literalHash('2n'));
});

test('a bigint literal differs from a numeric and a string literal', () => {
  assert.notEqual(literalHash('1n'), literalHash('1'));
  assert.notEqual(literalHash('1n'), literalHash(`'1n'`));
});

test('bigint literals beyond safe integer precision that differ by one have different hashes', () => {
  assert.notEqual(literalHash('9007199254740992n'), literalHash('9007199254740993n'));
});

test('positional parameter renames and formatting keep the hash of bigint literals', () => {
  const changed = body.replace('tax + 5', 'tax + 1n');
  const original = only(`function invoice(items, rate) ${changed}`).hash;
  const renamed = changed.replace(/\bitems\b/g, 'lines').replace(/\brate\b/g, 'percent');
  assert.equal(only(`function other(lines, percent) ${renamed}`).hash, original);
  const reformatted = changed.replace(/\s+/g, ' ').replace(/; /g, '; /* note */ ');
  assert.equal(only(`function invoice(items, rate) ${reformatted}`).hash, original);
});

function assertDistinct(left: string, right: string): void {
  const hashes = [literalHash(left), literalHash(right)] as const;
  for (const hash of hashes) assert.match(hash, /^[0-9a-f]{16}$/);
  assert.notEqual(hashes[0], hashes[1], `${left} ${right}`);
}

test('regular expression literals that differ only in pattern have different hashes', () => {
  assertDistinct('/ab/g', '/cd/g');
});

test('regular expression literals that differ only in flags have different hashes', () => {
  assertDistinct('/ab/', '/ab/g');
  assertDistinct('/ab/g', '/ab/i');
});

test('regular expression literals with escaped slashes have different hashes', () => {
  assertDistinct(String.raw`/a\/b/`, String.raw`/a\/c/`);
  assertDistinct(String.raw`/a\/b/`, String.raw`/a\/b/g`);
});

test('a regular expression literal differs from a string literal with the same text', () => {
  assertDistinct('/ab/g', `'/ab/g'`);
});

test('positional parameter renames and formatting keep the hash of regular expression literals', () => {
  const changed = body.replace('tax + 5', String.raw`tax + /a\/b  c/gi`);
  const original = only(`function invoice(items, rate) ${changed}`).hash;
  assert.match(original, /^[0-9a-f]{16}$/);
  const renamed = changed.replace(/\bitems\b/g, 'lines').replace(/\brate\b/g, 'percent');
  assert.equal(only(`function other(lines, percent) ${renamed}`).hash, original);
  const reformatted = changed
    .replace('tax + /', 'tax +\n    /* note */\n    /')
    .replace(/;\n/g, '; // note\n\n');
  assert.equal(only(`function invoice(items, rate) ${reformatted}`).hash, original);
});

for (const [position, left, right] of [
  ['head', '`a${rate}m${total}z`', '`b${rate}m${total}z`'],
  ['middle', '`a${rate}m${total}z`', '`a${rate}n${total}z`'],
  ['tail', '`a${rate}m${total}z`', '`a${rate}m${total}y`'],
] as const) {
  test(`templates that differ only in ${position} text have different hashes`, () => {
    assertDistinct(left, right);
  });
}

test('internal whitespace in interpolated template text changes the hash', () => {
  assertDistinct('`a b${rate}`', '`a  b${rate}`');
  assertDistinct('`${rate} b ${total}`', '`${rate}  b ${total}`');
  assertDistinct('`${rate}a b`', '`${rate}a  b`');
});

test('tagged templates that differ only in escape spelling have different hashes', () => {
  assertDistinct('tag`\\u0041${rate}`', 'tag`A${rate}`');
  assertDistinct('tag`${rate}\\u0041${total}`', 'tag`${rate}A${total}`');
  assertDistinct('tag`${rate}\\u0041`', 'tag`${rate}A`');
});

test('a changed template substitution changes the hash', () => {
  assertDistinct('`a${rate}z`', '`a${total}z`');
  assertDistinct('`a${rate + 1}z`', '`a${rate + 2}z`');
});

test('positional parameter renames and formatting keep the hash of interpolated templates', () => {
  const changed = body.replace('tax + 5', 'tax + `a ${rate}  b ${items.length} c`');
  const original = only(`function invoice(items, rate) ${changed}`).hash;
  assert.match(original, /^[0-9a-f]{16}$/);
  const renamed = changed.replace(/\bitems\b/g, 'lines').replace(/\brate\b/g, 'percent');
  assert.equal(only(`function other(lines, percent) ${renamed}`).hash, original);
  const reformatted = changed
    .replace('tax + `', 'tax +\n    /* note */\n    `')
    .replace('${rate}', '${\n      rate /* note */\n    }')
    .replace(/;\n/g, '; // note\n\n');
  assert.equal(only(`function invoice(items, rate) ${reformatted}`).hash, original);
});

test('a template without substitutions keeps the hash of the same string', () => {
  assert.equal(literalHash('`ab`'), literalHash(`'ab'`));
});

test('tagged templates without substitutions that differ only in escape spelling have different hashes', () => {
  assertDistinct('tag`\\x41`', 'tag`A`');
  assertDistinct('tag`\\u0041`', 'tag`A`');
});

test('tagged templates without substitutions keep tag and type arguments in the hash', () => {
  assertDistinct('tag`A`', 'other`A`');
  assertDistinct('tag<number>`A`', 'tag<string>`A`');
});

test('positional parameter renames and formatting keep the hash of tagged templates without substitutions', () => {
  const changed = body.replace('tax + 5', 'tax + rate.tag<number>`a  \\x41`');
  const original = only(`function invoice(items, rate) ${changed}`).hash;
  assert.equal(only(`function invoice(items, rate) ${changed}`).hash, original);
  const renamed = changed.replace(/\bitems\b/g, 'lines').replace(/\brate\b/g, 'percent');
  assert.equal(only(`function other(lines, percent) ${renamed}`).hash, original);
  const reformatted = changed
    .replace('rate.tag<number>', 'rate /* note */\n    .tag< number >\n    ')
    .replace(/;\n/g, '; // note\n\n');
  assert.equal(only(`function invoice(items, rate) ${reformatted}`).hash, original);
});

test('an untagged template with an escape keeps the hash of the cooked string', () => {
  assert.equal(literalHash('`\\x41`'), literalHash(`'A'`));
  assert.equal(literalHash('tag(`\\x41`)'), literalHash(`tag('A')`));
});
