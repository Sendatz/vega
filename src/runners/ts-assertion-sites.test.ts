import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { LineRange } from '../types.js';
import { matchingAssertionLocations } from './ts-assertion-sites.js';

function zeroContextDiff(base: string, current: string): string {
  if (base === current) return '';
  const directory = mkdtempSync(join(tmpdir(), 'svega-assertion-sites-'));
  try {
    writeFileSync(join(directory, 'base'), base);
    writeFileSync(join(directory, 'current'), current);
    const result = spawnSync('git', [
      'diff', '--no-index', '--no-ext-diff', '--no-color', '--text', '--unified=0', '--inter-hunk-context=0',
      'base', 'current',
    ], { cwd: directory, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    assert.equal(result.status, 1, result.stderr);
    return result.stdout;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function matching(
  base: string, current: string, changed: readonly number[] = [], file = 'src/a.ts',
  diff = zeroContextDiff(base, current),
): string[] {
  const ranges: LineRange[] = changed.map((line) => ({ start: line, end: line }));
  return [...matchingAssertionLocations(file, base, current, ranges, diff)];
}

const header = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n';
const without = (lines: readonly string[], ...removed: readonly number[]): string =>
  source(...lines.filter((_, index) => !removed.includes(index + 1)));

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
  const diff = `${header}@@ -0,0 +1 @@\n+x!;\n`;
  assert.deepEqual(matching(source('x!;'), source('x!;', 'x!;'), [1], 'src/a.ts', diff), ['2:2']);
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
  assert.deepEqual([...matchingAssertionLocations('a.ts', text, text, [{ start: 1, end: 2 }], '')], ['3:2']);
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

const hidden = (open: string, close: string): readonly string[] => [
  'export function render(input?: string) {',
  open,
  '  input!.trim();',
  close,
  "  const text = input ?? '';",
  '  text.trim();',
  '  input!.trim();',
  '}',
];

for (const [name, lines] of [
  ['block comment', hidden('  /*', '  */')],
  ['template string', hidden('  const doc = `', '  `;')],
] as const) {
  test(`does not give a removed assertion to a line exposed from a ${name}`, () => {
    assert.deepEqual(matching(source(...lines), without(lines, 2, 4, 7)), []);
  });

  test(`keeps only the old assertion when a ${name} is opened up`, () => {
    assert.deepEqual(matching(source(...lines), without(lines, 2, 4)), ['5:8']);
  });
}

test('maps lines across a multi-line deletion and blank lines', () => {
  const lines = ['a!;', '', 'drop();', 'drop();', '', 'b!;', ''];
  assert.deepEqual(matching(source(...lines), without(lines, 3, 4)), ['1:2', '4:2']);
  assert.deepEqual(matching(source(...lines), without(lines, 2)), ['1:2', '5:2']);
});

test('reads diff body lines that resemble headers as content', () => {
  const lines = ['const s = `', '-- a/a.ts', '++ b/a.ts', '@@ -1 +1 @@', '`;', 'x!;'];
  const current = source('const s = `', 'diff --git a/a b/b', '`;', 'x!;');
  assert.deepEqual(matching(source(...lines), current), ['4:2']);
});

test('follows files without a final newline', () => {
  assert.deepEqual(matching('x!;\nold();', 'x!;\nnew_();'), ['1:2']);
  assert.deepEqual(matching('x!;', 'y();\nx!;'), ['2:2']);
  assert.deepEqual(matching('x!;', 'x!;\ny();'), []);
});

test('rejects a multiline assertion whose middle line was replaced', () => {
  const base = source('const a = value', '  .first()', '  .last()!;');
  const current = source('const a = value', '  .other()', '  .last()!;');
  assert.deepEqual(matching(base, current), []);
});

const before = source('a!;', 'gone();', 'b!;');
const after = source('a!;', 'b!;');
const removal = '@@ -2 +1,0 @@\n-gone();\n';

test('accepts a hand-written deletion hunk', () => {
  assert.deepEqual(matching(before, after, [], 'src/a.ts', header + removal), ['1:2', '2:2']);
});

for (const [name, diff] of [
  ['is missing', ''],
  ['has no hunk', header],
  ['has no file headers', removal],
  ['has an unreadable hunk header', `${header}@@ -2 1,0 @@\n-gone();\n`],
  ['is truncated', `${header}@@ -2 +1,0 @@\n`],
  ['lacks its final newline', `${header}@@ -2 +1,0 @@\n-gone();`],
  ['starts a zero-length side on the wrong line', `${header}@@ -2 +2,0 @@\n-gone();\n`],
  ['miscounts a side', `${header}@@ -2,2 +1,0 @@\n-gone();\n`],
  ['contradicts the base text', `${header}@@ -2 +1,0 @@\n-kept();\n`],
  ['points outside the file', `${header}@@ -9 +8,0 @@\n-gone();\n`],
  ['repeats a hunk', header + removal + removal],
  ['mixes in a second file', header + removal + header + removal],
  ['has trailing text', `${header}${removal} b!;\n`],
] as const) {
  test(`returns nothing when the diff ${name}`, () => {
    assert.deepEqual(matching(before, after, [], 'src/a.ts', diff), []);
  });
}
