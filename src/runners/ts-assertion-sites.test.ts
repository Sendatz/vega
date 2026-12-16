import assert from 'node:assert/strict';
import test from 'node:test';
import type { LineRange } from '../types.js';
import { matchingAssertionLocations } from './ts-assertion-sites.js';

function matching(base: string, current: string, changed: readonly number[] = [], file = 'src/a.ts'): string[] {
  const ranges: LineRange[] = changed.map((line) => ({ start: line, end: line }));
  return [...matchingAssertionLocations(file, base, current, ranges)];
}

const functions = Array.from({ length: 51 }, (_, index) => `export function f${index}(x?: number) { return x!; }`);
const column = (line: string): number => line.indexOf('!') + 1;
const locations = (offset: number) => functions.map((line, index) => `${index + 1 + offset}:${column(line)}`);
const source = (...lines: readonly string[]): string => `${lines.join('\n')}\n`;

test('keeps 51 assertions when a clean line is added before them', () => {
  assert.deepEqual(matching(source(...functions), source('// clean', ...functions), [1]), locations(1));
});

test('keeps 51 assertions when a clean line is added after them', () => {
  assert.deepEqual(matching(source(...functions), source(...functions, 'export const clean = 1;'), [52]), locations(0));
});

test('excludes one added assertion', () => {
  const current = source(...functions, 'export const added = (y?: number) => y!;');
  assert.deepEqual(matching(source(...functions), current, [52]), locations(0));
});

test('rejects a same-count replacement', () => {
  assert.deepEqual(matching(source('const a = x!;'), source('const a = y!;'), [1]), []);
});

test('rejects a replacement even when the changed ranges miss it', () => {
  assert.deepEqual(matching(source('const a = x!;'), source('const a = y!;')), []);
});

test('does not let a new identical assertion take over a deleted one', () => {
  assert.deepEqual(matching(source('x!;', 'keep();'), source('keep();', 'x!;'), [2]), []);
});

test('does not let a changed copy consume the unchanged site', () => {
  assert.deepEqual(matching(source('x!;'), source('x!;', 'x!;'), [1]), ['2:2']);
});

test('consumes each base copy once', () => {
  assert.deepEqual(matching(source('x!;'), source('x!;', 'x!;')), ['1:2']);
});

test('pairs duplicates on the same line separately', () => {
  assert.deepEqual(matching(source('f(x!, x!);'), source('f(x!, x!);')), ['1:4', '1:8']);
});

test('rejects a line that gained a duplicate assertion', () => {
  assert.deepEqual(matching(source('f(x!);'), source('f(x!, x!);')), []);
});

test('locates each nested assertion', () => {
  assert.deepEqual(matching(source('a!!.b!;'), source('a!!.b!;')), ['1:6', '1:3', '1:2']);
});

test('keeps a multiline assertion under CRLF', () => {
  const base = 'const a = value\r\n  .first(\r\n  )!;\r\n';
  assert.deepEqual(matching(base, `// clean\r\n${base}// clean\r\n`, [1, 5]), ['4:4']);
});

test('excludes a multiline assertion that overlaps a changed line', () => {
  const base = source('const a = value', '  .first()!;');
  assert.deepEqual(matching(base, base, [1]), []);
});

test('excludes a range that covers several lines', () => {
  const text = source('a!;', 'b!;', 'c!;');
  assert.deepEqual([...matchingAssertionLocations('a.ts', text, text, [{ start: 1, end: 2 }])], ['3:2']);
});

test('rejects a site whose line endings differ from the base', () => {
  assert.deepEqual(matching('x!;\r\n', 'x!;\n'), []);
});

test('counts changed lines by newline only', () => {
  const text = 'const s = 1;\r x!;\ny!;\n';
  assert.deepEqual(matching(text, text, [2]), ['2:3']);
});

test('ignores comments, logical not, inequality and definite assignment', () => {
  const text = source('// x!', '/* y! */', "const s = 'z!';", 'if (!a && b != c && d !== e) {}', 'let f!: number;', 'class C { g!: string; }');
  assert.deepEqual(matching(text, text), []);
});

test('parses TSX by file extension', () => {
  const text = source('const a = <div title={t!}>Hi!</div>;');
  assert.deepEqual(matching(text, text, [], 'src/a.tsx'), ['1:24']);
});

test('returns nothing when either side does not parse', () => {
  assert.deepEqual(matching(source('x!;'), source('x!;', 'const = ;'), [2]), []);
  assert.deepEqual(matching(source('x!;', 'const = ;'), source('x!;')), []);
});

test('returns nothing for a new file', () => {
  assert.deepEqual(matching('', source('x!;'), [1]), []);
});
