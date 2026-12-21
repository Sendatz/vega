import assert from 'node:assert/strict';

import { test } from 'node:test';

import { selectedSpecFile } from './direct-node-spec.js';

import { workspaceFiles } from './report-files.js';

import { counts, duration, filePoint, input, known, multiline, nodeSpecFiles, report, script, short, stdout, titlePoint } from './spec-file-selection.test.fixture.js';

test('accepts either point order and optional duration without deciding if a title is a test', () => {
  for (const files of [nodeSpecFiles, [script, multiline]]) {
    for (const points of [filePoint + titlePoint, titlePoint + filePoint, filePoint + '✔ check.cjs (0ms)\n']) {
      for (const tail of [counts, counts + duration]) {
        assert.equal(selectedSpecFile({ ...input, nodeSpecFiles: files, stdout: points + tail }, known), multiline);
      }
    }
  }
  const limit = stdout.replace('arithmetic', 'arithmetic' + 'x'.repeat(4096 - stdout.length));
  assert.equal(selectedSpecFile({ ...input, stdout: limit }, known), multiline);
  assert.equal(selectedSpecFile({ ...input, stdout: limit.replace('arithmetic', 'arithmetic!') }, known), undefined);
});

test('requires two selected literal leaves and positive lookups for both, even at the probe limit', () => {
  assert.equal(selectedSpecFile(report, known), undefined);
  assert.equal(selectedSpecFile(input, workspaceFiles(undefined)), undefined);
  for (const absent of nodeSpecFiles) {
    assert.equal(selectedSpecFile(input, (name) => name !== absent), undefined);
    assert.equal(selectedSpecFile(input, (name, whenExhausted = true) => name !== absent || whenExhausted), undefined);
  }
  for (const files of [
    [], [multiline], [multiline, script, short], [short, script], [multiline, short], [script, script],
    [multiline, './check.cjs'], [multiline, '*.cjs'], [multiline, script + '\n'], [multiline, 'a'.repeat(253) + '.js'],
  ]) assert.equal(selectedSpecFile({ ...input, nodeSpecFiles: files }, () => true), undefined, JSON.stringify(files));
  const maxName = `a\n${'✔'.repeat(84)}b`;
  for (const name of [maxName, maxName + 'x', 'a\n\nb', 'a\n', 'a\n../b', 'a\n*']) {
    const data = { ...input, nodeSpecFiles: [name, script], stdout: stdout.replace(multiline, name) };
    assert.equal(selectedSpecFile(data, () => true), name === maxName ? name : undefined, name);
  }
});

test('rejects substitutions, diagnostics, extra points and incomplete or repeated reports', () => {
  assert.equal(selectedSpecFile({ ...input, exitCode: 1 }, known), undefined);
  assert.equal(selectedSpecFile({ ...input, stderr: '\n' }, known), undefined);
  for (const raw of [
    '', stdout.repeat(2), 'diagnostic\n' + stdout, stdout + 'diagnostic\n', stdout + '\n', titlePoint + stdout,
    stdout.replace(multiline, short), stdout.replace('batch', 'other'), stdout.replace('\n', '\r\n'),
    stdout.replace('batch', 'ba\x1b[31mtch'), stdout.replace('arithmetic', ''), stdout.replace('arithmetic', 'é'),
    stdout.replace('arithmetic', 'a\tb'), stdout.replace('arithmetic', '✔ other'), stdout.replace('arithmetic', 'ℹ'),
    stdout.replace('tests 2', 'tests 1'), stdout.replace('pass 2', 'pass 1'), stdout.replace('fail 0', 'fail 1'),
    stdout.replace('ℹ suites 0\n', ''), stdout.replace('ℹ todo 0\n', ''), stdout.replace('ℹ skipped 0', 'ℹ todo 0'),
    stdout.replace('ℹ cancelled 0\nℹ skipped 0', 'ℹ skipped 0\nℹ cancelled 0'), stdout.replace(duration, duration.repeat(2)),
  ]) assert.equal(selectedSpecFile({ ...input, stdout: raw }, known), undefined, raw);
});

test('requires unsigned decimal durations on both points and any duration line', () => {
  for (const invalid of ['', '.', '.5', '1.', '1.2.3', '-1', '+1', '1e2', 'NaN', 'Infinity']) {
    for (const value of ['9ms', '0.1ms', '13.5']) {
      const raw = stdout.replace(value, invalid + (value.endsWith('ms') ? 'ms' : ''));
      assert.equal(selectedSpecFile({ ...input, stdout: raw }, known), undefined, raw);
    }
  }
});
