import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesEvidencePath, matchesPolicyPattern, matchesProtectedPath } from './policy-pack.js';

test('pack selector patterns still normalize separators and keep brackets literal', () => {
  assert.equal(matchesPolicyPattern('src\\**\\*.ts', 'src/a/b.ts'), true);
  assert.equal(matchesPolicyPattern('./src/*.ts', 'src\\a.ts'), true);
  assert.equal(matchesPolicyPattern('a[0-9]', 'a[0-9]'), true);
  assert.equal(matchesPolicyPattern('a[0-9]', 'a1'), false);
});

test('protected path rules still normalize separators and read bracket classes', () => {
  const rule = { pattern: 'secrets\\key-[0-9].env', matchMode: 'glob' } as const;
  assert.equal(matchesProtectedPath(rule, 'secrets/key-1.env'), true);
  assert.equal(matchesProtectedPath(rule, '.\\secrets\\key-2.env'), true);
  assert.equal(matchesProtectedPath(rule, 'secrets/key-a.env'), false);
});

function assertMatches(pattern: string, matching: readonly string[], nonmatching: readonly string[]): void {
  for (const path of matching) assert.equal(matchesEvidencePath(pattern, path), true, `${pattern} should match ${path}`);
  for (const path of nonmatching) assert.equal(matchesEvidencePath(pattern, path), false, `${pattern} should not match ${path}`);
}

test('evidence globs support ranges and negated classes', () => {
  assertMatches('shot-[0-9].png', ['shot-7.png'], ['shot-a.png']);
  assertMatches('shot-[!0-9].png', ['shot-a.png'], ['shot-7.png']);
  assertMatches('shot-[^0-9].png', ['shot-a.png'], ['shot-7.png']);
  assertMatches('a[!x]b', ['ayb'], ['a/b', 'axb']);
});

test('evidence ? matches exactly one character within a segment', () => {
  assertMatches('run?.log', ['run1.log'], ['run.log', 'run12.log', 'run/.log']);
});

test('evidence **/ spans zero or more directories', () => {
  assertMatches('out/**/shot.png', ['out/shot.png', 'out/a/shot.png', 'out/a/b/shot.png'], ['outx/shot.png', 'out/ashot.png']);
});

test('evidence paths never treat a backslash as a slash', () => {
  assertMatches('logs\\d', ['logs\\d'], ['logs/d', 'logsd', 'logs7']);
  assertMatches('logs/d', ['logs/d'], ['logs\\d']);
  assertMatches('x[\\d]', ['x\\', 'xd'], ['x7', 'x/']);
  assertMatches('out/*.png', ['out/a\\b.png'], ['out\\a.png']);
});

test('evidence drive-like segments are literal', () => {
  assertMatches('C:/out/*.png', ['C:/out/a.png'], ['out/a.png', 'D:/out/a.png', 'C:\\out\\a.png']);
});

test('evidence patterns accept a leading ./', () => {
  assertMatches('./out/*.json', ['out/report.json'], ['other/report.json']);
});

test('evidence matching refuses NUL in either input', () => {
  assertMatches('a*', ['ab'], ['a\0b']);
  assertMatches('a\0b', [], ['a\0b']);
  assertMatches('out/run[!\0].log', [], ['out/run1.log']);
});

test('evidence globs do not match adjacent paths', () => {
  assertMatches('out/report.json', ['out/report.json'], ['out/report.jsonl', 'out/reportxjson', 'xout/report.json', 'out/sub/report.json']);
});
