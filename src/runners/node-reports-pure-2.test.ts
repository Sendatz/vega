import assert from 'node:assert/strict';

import { test } from 'node:test';

import type { NamesFile } from './report-files.js';

import { classifyTestExecution } from './test-evidence.js';

import { ANSI_NAME, parse, single, summary, tapReport } from './node-reports.test.fixture.js';

test('TAP interruptions require their own header and ignore directives, nested points and logs', () => {
  const pass = tapReport(['ok 1 - adds']);
  for (const other of [
    'Bail out! log',
    'not ok - log',
    'TAP version 14\nBail out! log',
    'TAP version 13\nTAP version 14\nBail out! log',
    'TAP version 13\n    Bail out! nested\n    not ok - nested\n1..1',
    'TAP version 13\n# Bail out! log\n# not ok - log',
    'TAP version 13\nnot ok - later # TODO reason\nnot ok omitted #skip\n1..2',
    'TAP version 13\nnot ok\nTAP version 13\n1..1',
    'TAP version 13\n1..1\nTAP version 13\nnot ok 1',
  ]) {
    assert.equal(classifyTestExecution({ exitCode: 0, stdout: pass + other, stderr: '' }).status, 'success', other);
  }
});

test('only a named top-level TAP failure without a directive blocks a passing report', () => {
  const pass = tapReport(['ok 1 - adds']);
  for (const other of [
    'not ok 1 - log',
    '# Subtest: log\nnot ok 1 - log',
    'TAP version 14\nnot ok 1 - log',
    'TAP version 13\n    not ok 1 - nested',
    'TAP version 13\n# not ok 1 - log',
    'TAP version 13\nnot ok 1',
    'TAP version 13\nnot ok 1 - ',
    'TAP version 13\nnot ok x - broken',
    'TAP version 13\nnot ok 1 - later # TODO reason',
    'TAP version 13\nnot ok 1 - omitted #skip',
  ]) {
    assert.deepEqual(parse(other), { reports: [], malformed: false }, other);
    assert.deepEqual(parse(pass + other), single('tap', 1, 1, 0, true), other);
  }
});

test('completed TAP failures remain decisive and genuine passes beside TODO still count', () => {
  const failure = tapReport(['not ok 1 - broken'], { pass: 0, fail: 1 });
  const partial = 'TAP version 13\nnot ok 1 - interrupted\n';
  const mixed = ['TAP version 13', 'ok 1 - adds', 'not ok 2 - later # TODO', '1..2',
    ...summary('#', { tests: 2, todo: 1 }), ''].join('\n');
  assert.deepEqual(parse(mixed), single('tap', 2, 1, 1, true));
  assert.deepEqual(parse(failure + mixed), {
    reports: [
      { format: 'tap', counts: { total: 1, passed: 0, failed: 1, skipped: 0, cancelled: 0 }, positiveProof: false },
      ...single('tap', 2, 1, 1, true).reports,
    ],
    malformed: false,
  });
  for (const stdout of [failure + partial, partial + failure, mixed + failure]) {
    assert.equal(classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status, 'failure');
  }
});

test('keeps repeated summaries in order, TAP first, each with its own proof', () => {
  const printed = tapReport(['ok 1 - adds']) + ['✔ adds (1ms)', ...summary('ℹ'), ...summary('ℹ', { tests: 2, pass: 2 })].join('\n');
  assert.deepEqual(parse(printed), {
    reports: [
      ...single('tap', 1, 1, 0, true).reports,
      ...single('node-spec', 1, 1, 0, true).reports,
      ...single('node-spec', 2, 2, 0, false).reports,
    ],
    malformed: false,
  });
});

test('treats a raw TAP name that names a file as a load only at the top level', () => {
  const namesFile: NamesFile = (name) => name === ANSI_NAME;
  assert.deepEqual(parse(tapReport([`ok 1 - ${ANSI_NAME}`]), namesFile), single('tap', 1, 1, 0, false));
  assert.deepEqual(parse(tapReport([`ok 1 - ${ANSI_NAME}`])), single('tap', 1, 1, 0, true));
  assert.deepEqual(parse(tapReport([`    ok 1 - ${ANSI_NAME}`, 'ok 1 - parent']), namesFile), single('tap', 1, 1, 0, true));
});
