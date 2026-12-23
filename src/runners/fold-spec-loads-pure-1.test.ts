import assert from 'node:assert/strict';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import { foldSplitLabels } from './fold-spec-loads.js';

import type { NamesFile } from './report-files.js';

import { specPassingPoint } from './report-points.js';

import { splitReportLines } from './report-lines.js';

import { summarizedPoints } from './spec-shape.js';

import { classifyTestExecution } from './test-evidence.js';

import { blanked, fold, knownFiles, summary } from './fold-spec-loads.test.fixture.js';

test('blanks names split by line feeds even when they hold count and pass lookalikes', () => {
  const names = ['measure (14ms)\nℹ tests 1\nℹ pass 1\nend', 'load (1ms)\n✔ second', 'tail\n'];
  const printed = [...names.flatMap((name) => `✔ ${name} (9ms)`.split('\n')), ...summary(3)];
  const result = fold(printed, knownFiles(...names));
  assert.deepEqual(result.lines, blanked(result.input, [0, 3], [4, 5], [6, 7]));
  assert.deepEqual([...result.fileLoads], [0, 4, 6]);
  assert.equal(result.limitAtEnd, 0);
});

test('matches a file name that holds ANSI codes through the raw printed span', () => {
  const name = 'a\x1b[31mb (1ms)\n✔ tail';
  for (const label of [`✔ ${name} (9ms)`, `\x1b[32m✔ ${name} \x1b[90m(9ms)\x1b[39m\x1b[39m`]) {
    const result = fold([...label.split('\n'), ...summary(1)], knownFiles(name));
    assert.deepEqual(result.lines, blanked(result.input, [0, 1]));
    assert.deepEqual([...result.fileLoads], [0]);
  }
});

test('treats Unicode line and paragraph separators as file name content', () => {
  for (const separator of ['\u2028', '\u2029']) {
    const name = `line${separator}break`;
    assert.equal(specPassingPoint([`✔ ${name} (1ms)`], 0, knownFiles(name), `✔ ${name} (1ms)`), 'file-load');
  }
});

test('keeps a later path separator in the unenumerated candidate window from certifying it away', () => {
  let certificates = 0;
  const names = Object.assign((_name: string) => false, {
    noMultilineChildren: () => {
      certificates += 1;
      return true;
    },
  });
  const lines = [
    ...Array.from({ length: 8 }, (_, index) => `✔ head${index} (1ms)`),
    ...summary(1),
    ...Array.from({ length: 8 }, (_, index) => `✔ middle${index} (1ms)`),
    '✔ later/path (1ms)',
    ...summary(1),
    'ℹ duration_ms 3',
  ];
  fold(lines, names);
  assert.equal(certificates, 0);
});

test('keeps the longest file name when a shorter one matches its start', () => {
  const printed = ['✔ run (2ms)', 'segment (3ms)', '✔ more (9ms)', ...summary(1)];
  const result = fold(printed, knownFiles('run (2ms)\nsegment', 'run (2ms)\nsegment (3ms)\n✔ more'));
  assert.deepEqual(result.lines, blanked(result.input, [0, 2]));
  assert.deepEqual([...result.fileLoads], [0]);
});

test('a longer split name cannot hide a second file load beside a printed checkmark', { skip: process.platform === 'win32' }, async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const first = 'a (3ms)\nend';
  await writeFile(join(root, first), '');
  for (const last of ['c.cjs', 'c\x1b[31mheck']) {
    await writeFile(join(root, last), '');
    await writeFile(join(root, `${first} (9ms)\n✔ ${last}`), '');
    const lines = ['✔ arithmetic (1ms)', `✔ ${first} (9ms)`, `✔ ${last} (9ms)`];
    const classify = (...tail: readonly string[]) => classifyTestExecution({
      exitCode: 0, stdout: [...lines, ...tail].join('\n'), stderr: '', workspace: { root, cwd: root },
    });
    const empty = classify(...summary(2));
    assert.deepEqual([empty.status, empty.passed], ['unknown', 2], last);
    const beside = classify('✔ genuine (2ms)', ...summary(3));
    assert.deepEqual([beside.status, beside.passed], ['success', 3], last);
  }
});

test('multiple summaries refuse uncertain loads and bound distinct crossing lookups', () => {
  const refusing: NamesFile = (_name, whenExhausted = true) => whenExhausted;
  const uncertain = fold(['✔ head', ...summary(1), 'tail (2ms)', ...summary(1)], refusing);
  assert.ok(uncertain.loadLimits.every((limit) => limit === Number.MAX_SAFE_INTEGER));

  const starts = Array.from({ length: 40 }, (_, index) => `✔ head${index}`);
  const ends = Array.from({ length: 40 }, (_, index) => `tail${index} (2ms)`);
  const crossed = new Set<string>();
  const uniqueNames = new Set<string>();
  fold([...starts, ...summary(1), ...ends, ...summary(1)], (name) => {
    uniqueNames.add(name);
    const lines = name.split('\n');
    if (lines[0]?.startsWith('head') && lines.some((_, index) => summarizedPoints(lines, index) !== undefined)
      && lines.some((line) => /^tail\d+(?: \(2ms\))?$/.test(line))) crossed.add(name);
    return false;
  });
  assert.ok(crossed.size > 0);
  assert.ok(crossed.size <= 32, `${crossed.size}`);
  assert.ok(uniqueNames.size <= 256, `${uniqueNames.size}`);
});

test('bounds timed tails that cross summaries at 31, 32, 33, and 64 distinct spans', () => {
  for (const [tails, expected] of [[31, 31], [32, 32], [33, 32], [64, 32]] as const) {
    const crossed = new Set<string>();
    const lines = ['✔ head', ...summary(1), ...Array.from({ length: tails }, (_, index) => `tail${index} (2ms)`), ...summary(1)];
    const output = lines.join('\n');
    const source = splitReportLines(output);
    const result = foldSplitLabels(lines, source, (name) => {
      const parts = name.split('\n');
      if (parts[0] === 'head' && parts.some((_, index) => summarizedPoints(parts, index) !== undefined)
        && parts.some((line) => /^tail\d+(?: \(2ms\))?$/.test(line))) crossed.add(name);
      return false;
    });
    assert.equal(crossed.size, expected, `${tails}`);
    assert.equal(result.loadLimits.length, lines.length);
  }
});

test('counts summary crossings with omitted suite totals', () => {
  const lines = ['✔ head', 'ℹ tests 1', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0', 'tail (2ms)'];
  const output = lines.join('\n');
  const source = splitReportLines(output);
  const crossed = new Set<string>();
  foldSplitLabels(lines, source, (name) => {
    const parts = name.split('\n');
    if (parts[0] === 'head' && parts.some((_, index) => summarizedPoints(parts, index) !== undefined)) crossed.add(name);
    return false;
  });
  assert.equal(crossed.size, 1);
});

test('keeps a covered file load possible when the shared lookup budget runs out', () => {
  const shorter = 'a (3ms)\nend';
  const longer = `${shorter} (9ms)\n✔ last`;
  const printed = [...`✔ ${longer} (1.5ms)`.split('\n'), ...summary(1)];
  const known = knownFiles(shorter, longer);
  const exhausted = fold(printed, (name, whenExhausted = true) => known(name) || whenExhausted);
  assert.deepEqual([...exhausted.fileLoads], [0, 2]);
  assert.deepEqual([...fold(printed, known).fileLoads], [0]);
});

test('leaves ordinary points alone, including single line names and tests that together spell a file name', () => {
  const printed = ['✔ a (1ms)', '✔ b (2ms)', '✔ load.mjs (3ms)', 'request finished (3ms)', ...summary(3)];
  const before = [...printed];
  const result = fold(printed, knownFiles('load.mjs', 'a (1ms)\n✔ b'));
  assert.deepEqual(result.lines, before);
  assert.deepEqual(result.input, before);
  assert.deepEqual([...result.fileLoads], []);
  assert.deepEqual(result.loadLimits, before.map(() => 0));
});

test('blanks adjacent split names and keeps nested suites with their closing lines', () => {
  const names = ['load (1ms)\n✔ second', 'other (1ms)\n✔ third'];
  const loads = names.flatMap((name) => `✔ ${name} (9ms)`.split('\n'));
  const suite = ['▶ outer', '  ▶ inner', '    ✔ adds (1ms)', '  ✔ inner (2ms)', '✔ outer (3ms)'];
  const counts = summary(3, 2);

  const before = fold([...loads, ...suite, ...counts], knownFiles(...names));
  assert.deepEqual(before.lines, blanked(before.input, [0, 3]));
  assert.deepEqual([...before.fileLoads], [0, 2]);
  assert.equal(before.limitAtEnd, 0);

  const after = fold([...suite, ...loads, ...counts], knownFiles(...names));
  assert.deepEqual(after.lines, blanked(after.input, [5, 8]));
  assert.deepEqual([...after.fileLoads], [5, 7]);
  assert.equal(after.limitAtEnd, 0);
});
