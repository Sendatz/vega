import assert from 'node:assert/strict';

import { test } from 'node:test';

import { classifyTestExecution } from './test-evidence.js';

import { parse, single, summary, tapReport } from './node-reports.test.fixture.js';

test('reads complete synthetic summaries', () => {
  assert.deepEqual(parse(tapReport(['ok 1 - adds'])), single('tap', 1, 1, 0, true));
  assert.deepEqual(parse(['✔ adds (1ms)', ...summary('ℹ')].join('\n')), single('node-spec', 1, 1, 0, true));
  assert.deepEqual(
    parse(tapReport(['not ok 1 - adds'], { pass: 0, fail: 1 })).reports.map((report) => report.counts.failed),
    [1],
  );
});

test('flags incomplete, contradictory and out of order summaries', () => {
  for (const marker of ['#', 'ℹ'] as const) {
    const lines = summary(marker);
    const replaced = (index: number, ...next: readonly string[]) => [...lines.slice(0, index), ...next, ...lines.slice(index + 1)];
    const broken: Readonly<Record<string, readonly string[]>> = {
      truncated: lines.slice(0, -1),
      contradictory: summary(marker, { pass: 2 }),
      missing: replaced(3),
      unreadable: replaced(2, `${marker} pass many`),
      unsafe: replaced(0, `${marker} tests 99999999999999999999`),
      restarted: [...lines.slice(0, 3), ...lines],
      repeatedSuites: replaced(1, `${marker} suites 0`, `${marker} suites 0`),
    };
    for (const [label, body] of Object.entries(broken)) {
      const printed = marker === '#' ? ['TAP version 13', 'ok 1 - adds', '1..1', ...body] : ['✔ adds (1ms)', ...body];
      assert.equal(parse(printed.join('\n')).malformed, true, `${marker} ${label}`);
    }
  }
});

test('reads TAP counts only inside a TAP frame', () => {
  const printed = ['ok 1 - adds', '1..1', ...summary('#')];
  assert.deepEqual(parse(printed.join('\n')), { reports: [], malformed: false });
  assert.deepEqual(parse(['TAP version 13', 'ok 1 - adds', ...summary('#')].join('\n')), { reports: [], malformed: false });
  assert.deepEqual(parse(['', '> demo@1.0.0 test', '> node --test', '', 'TAP version 13', ...printed].join('\n')), single('tap', 1, 1, 0, true));
});

test('each TAP failure or cancellation needs its own header and top-level plan', () => {
  const status = (stdout: string) => classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status;
  const spec = ['✔ adds (1ms)', ...summary('ℹ'), ''].join('\n');
  const pass = tapReport(['ok 1 - adds']);
  const point = 'TAP version 13\nnot ok 1 - broken\n';
  const counts = [...summary('#', { pass: 0, fail: 1 }), ''].join('\n');
  const failure = point + '1..1\n' + counts;
  const cancellation = tapReport([], { pass: 0, cancelled: 1 });
  for (const report of [failure, cancellation]) {
    assert.equal(status(spec + pass + report), 'failure');
    assert.equal(status(spec + report + pass), 'failure');
    assert.equal(status(spec + point + report), 'failure');
    assert.equal(status(spec + report + point), 'failure');
  }
  for (const partial of [
    point + counts,
    point + '    1..1\n' + counts,
    point + '1..1\nTAP version 13\n' + counts,
    point + '1..1\n# tests 1\nTAP version 13\n' + counts,
    point + '1..1\n' + counts.replace('# fail 1', '# fail 2'),
    point + '1..1\n' + counts.replace('# suites 0', '# suites 0\n# suites 0'),
  ]) {
    for (const other of [spec, pass]) {
      assert.equal(status(other + partial), 'unknown', partial);
      assert.equal(status(partial + other), 'unknown', partial);
    }
  }
  assert.equal(status(spec + '1..1\n' + counts), 'success');
  assert.equal(status(spec + '  TAP version 13\n1..1\n' + counts), 'success');
  assert.equal(status('TAP version 13\nok 1 - orphan\n' + tapReport([])), 'unknown');
  const plan = 'TAP version 13\n1..1\n';
  const unplanned = pass.replace('1..1\n', '');
  assert.equal(status(plan + unplanned), 'unknown');
  assert.equal(status(unplanned + plan), 'unknown');
});

test('an unfinished TAP failure blocks passing reports in either stream or order', () => {
  const point = 'TAP version 13\n# Subtest: broken\nnot ok 1 - broken\n';
  const banner = '\n> demo@1.0.0 test\n> node --test\n\n';
  const diagnostics = "  ---\n  type: 'test'\n  error: 'broken'\n  ...\n";
  const classify = (stdout: string, stderr = '') => classifyTestExecution({ exitCode: 0, stdout, stderr });
  const spec = ['✔ adds (1ms)', ...summary('ℹ'), ''].join('\n');
  for (const partial of [
    point,
    banner + point,
    (banner + point.replace('not ok', '\x1b[31mnot ok\x1b[39m') + diagnostics).replaceAll('\n', '\r\n'),
    point + diagnostics + '1..1\n',
    point + '1..1\n# tests',
    point + '1..1\n# tests 1\n# pass 0\n# fail 1\n',
    'TAP version 13\nnot ok 12 - literal \\# TODO',
    'TAP version 13\nnot ok - broken\n',
    'TAP version 13\nnot ok - broken\n1..1\n',
    'TAP version 13\nnot ok broken\n1..1\n',
    'TAP version 13\n1..1\nnot ok 1 broken\n',
    'TAP version 13\nnot ok\n1..1\n',
    'TAP version 13\nBail out! crash\n',
    'TAP version 13\r\n\x1b[31mBail out!\x1b[0m\r\nTAP version 13\r\n',
  ]) {
    assert.deepEqual(parse(partial), { reports: [], malformed: true }, partial);
    assert.deepEqual(classify(partial), { status: 'unknown' }, partial);
    for (const pass of [spec, tapReport(['ok 1 - adds']), 'Tests: 1 passed, 1 total\n']) {
      assert.deepEqual(classify(pass, partial), { status: 'unknown' }, partial);
      assert.deepEqual(classify(partial, pass), { status: 'unknown' }, partial);
      assert.deepEqual(classify(pass + partial), { status: 'unknown' }, partial);
      assert.deepEqual(classify(partial + pass), { status: 'unknown' }, partial);
      assert.deepEqual(classify('', pass + partial), { status: 'unknown' }, partial);
      assert.deepEqual(classify('', partial + pass), { status: 'unknown' }, partial);
    }
  }
});

test('TAP failure plans count unnumbered points without proving a pass', () => {
  const classify = (stdout: string, stderr = '') => classifyTestExecution({ exitCode: 0, stdout, stderr });
  const interrupted = 'TAP version 13\nBail out! crash\n';
  const counts = summary('#', { tests: 2, fail: 1 });
  for (const points of [['ok - adds', 'not ok 2 - broken'], ['ok 1 - adds', 'not ok broken']]) {
    const failure = ['TAP version 13', ...points, '1..2', ...counts, ''].join('\n');
    assert.equal(classify(failure, interrupted).status, 'failure');
    assert.equal(classify(interrupted + failure).status, 'failure');
    assert.deepEqual(classify(failure.replace('1..2', '1..1')), { status: 'unknown' });
  }
  assert.equal(classify(tapReport(['ok - adds'])).status, 'unknown');
  assert.deepEqual(classify(tapReport(['not ok - broken'])), { status: 'unknown' });
});
