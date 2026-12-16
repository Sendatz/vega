import assert from 'node:assert/strict';
import test from 'node:test';
import type { GateFinding, GateReport, RatchetedCheckResult, WorkEvent } from '../types.js';
import { formatAgentFixFeedback, repeatedReviewAdvice } from './agent-fix-feedback.js';

function finding(overrides: Partial<GateFinding> = {}): GateFinding {
  return {
    tool: 'tsc',
    ruleId: 'TS2322',
    file: 'src/a.ts',
    line: 1,
    severity: 'error',
    message: 'Type mismatch.',
    ...overrides,
  };
}

function check(blocking: readonly GateFinding[]): RatchetedCheckResult {
  return {
    tool: 'tsc',
    mode: 'diff-lines',
    status: blocking.length === 0 ? 'pass' : 'fail',
    durationMs: 1,
    blocking,
    suppressedBaselineCount: 0,
    command: 'tsc --noEmit',
  };
}

function failing(...groups: readonly (readonly GateFinding[])[]): Pick<GateReport, 'status' | 'checks'> {
  return { status: 'fail', checks: groups.map(check) };
}

test('a passing report yields no findings and a pass prompt', () => {
  assert.deepEqual(formatAgentFixFeedback({ status: 'pass', checks: [check([])] }), {
    status: 'pass',
    totalFindings: 0,
    shownFindings: 0,
    truncated: false,
    files: [],
    prompt: 'All checks passed.',
  });
});

test('findings from all checks are grouped by file in a deterministic order', () => {
  const result = formatAgentFixFeedback(failing(
    [
      finding({ file: 'src/b.ts', line: 2 }),
      finding({ file: 'src/a.ts', line: 10 }),
      finding({ file: 'src/a.ts', line: 2, column: 4, ruleId: 'B' }),
    ],
    [
      finding({ file: 'src/a.ts', line: 2, column: 4, ruleId: 'A', message: 'second' }),
      finding({ file: 'src/a.ts', line: 2, column: 4, ruleId: 'A', message: 'first' }),
      finding({ file: 'src/a.ts', line: 2 }),
    ],
  ));

  assert.equal(result.status, 'fail');
  assert.deepEqual(
    result.files.map(({ file, findings }) => [
      file,
      findings.map(({ line, column, ruleId, message }) => [line, column, ruleId, message]),
    ]),
    [
      ['src/a.ts', [
        [2, undefined, 'TS2322', 'Type mismatch.'],
        [2, 4, 'A', 'first'],
        [2, 4, 'A', 'second'],
        [2, 4, 'B', 'Type mismatch.'],
        [10, undefined, 'TS2322', 'Type mismatch.'],
      ]],
      ['src/b.ts', [[2, undefined, 'TS2322', 'Type mismatch.']]],
    ],
  );
});

test('findings on the same line at different columns stay separate', () => {
  const result = formatAgentFixFeedback(failing([finding({ column: 8 }), finding({ column: 2 })]));

  assert.equal(result.totalFindings, 2);
  assert.deepEqual(result.files[0]?.findings.map(({ column }) => column), [2, 8]);
});

test('identical findings across checks collapse into one', () => {
  const duplicate = finding({ column: 3, fixHint: 'Narrow the type.' });
  const result = formatAgentFixFeedback(failing([duplicate, { ...duplicate }], [{ ...duplicate }]));

  assert.equal(result.totalFindings, 1);
  assert.equal(result.shownFindings, 1);
  assert.deepEqual(result.files, [{
    file: 'src/a.ts',
    findings: [{ line: 1, column: 3, ruleId: 'TS2322', tool: 'tsc', message: 'Type mismatch.', fixHint: 'Narrow the type.' }],
  }]);
});

test('the prompt lists each file once with one line per finding', () => {
  const result = formatAgentFixFeedback(failing([
    finding({ column: 3, message: 'Type mismatch.\n  Expected string.', fixHint: 'Narrow the type.' }),
    finding({ file: 'src/b.ts', line: 7, tool: 'policy', ruleId: 'no-any' }),
  ]));

  assert.equal(result.prompt, [
    'Fix 2 findings:',
    'src/a.ts',
    '  1:3 [tsc TS2322] Type mismatch. Expected string. Hint: Narrow the type.',
    'src/b.ts',
    '  7 [policy no-any] Type mismatch.',
  ].join('\n'));
});

test('maxFindings keeps the first findings in sort order and reports truncation', () => {
  const report = failing([finding({ line: 3 }), finding({ line: 1 }), finding({ line: 2 }), finding({ line: 1 })]);
  const result = formatAgentFixFeedback(report, { maxFindings: 2 });

  assert.equal(result.totalFindings, 3);
  assert.equal(result.shownFindings, 2);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.files[0]?.findings.map(({ line }) => line), [1, 2]);
  assert.match(result.prompt, /^Fix 2 of 3 findings:\n/);
});

test('output is capped at 25 findings by default', () => {
  const result = formatAgentFixFeedback(failing(Array.from({ length: 26 }, (_, index) => finding({ line: index + 1 }))));

  assert.equal(result.totalFindings, 26);
  assert.equal(result.shownFindings, 25);
  assert.equal(result.truncated, true);
});

test('a maxFindings that is not a positive safe integer throws', () => {
  for (const maxFindings of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => formatAgentFixFeedback(failing([finding()]), { maxFindings }), RangeError);
  }
});

test('a missing column and column 0 truncate identically regardless of input order', () => {
  const findings = [finding(), finding({ column: 0 })];
  const forward = formatAgentFixFeedback(failing(findings), { maxFindings: 1 });
  const reversed = formatAgentFixFeedback(failing([...findings].reverse()), { maxFindings: 1 });

  assert.deepEqual(forward, reversed);
});

test('a non-passing report without findings does not claim that checks passed', () => {
  const report: Pick<GateReport, 'status' | 'checks'> = {
    status: 'error',
    checks: [{ ...check([]), status: 'error', error: 'tsc unavailable' }],
  };
  const result = formatAgentFixFeedback(report);

  assert.equal(result.status, 'fail');
  assert.equal(result.totalFindings, 0);
  assert.equal(result.prompt, 'Checks failed without structured line findings. Inspect the raw check output.');
});

function review(from: WorkEvent['from'], to: WorkEvent['to'], note: string, at: string): WorkEvent {
  return { at, from, to, cause: 'verdict', note };
}

function passedGate(at: string): WorkEvent {
  return { at, from: 'in-progress', to: 'checks-passed', cause: 'gate' };
}

const repeatedNotes = 'Invariant: money.rounding\nFeature: billing\nRepro: test/billing.test.ts#rounding';

function repeatedHistory(note = repeatedNotes): WorkEvent[] {
  return [
    review('checks-passed', 'in-progress', note, '2026-01-01T00:00:00.000Z'),
    passedGate('2026-01-01T00:01:00.000Z'),
    review('checks-passed', 'in-progress', note, '2026-01-01T00:02:00.000Z'),
  ];
}

test('repeated review advice requires two identical invariant failures around a passing gate', () => {
  assert.deepEqual(repeatedReviewAdvice(repeatedHistory()), {
    invariant: 'money.rounding',
    counterexample: 'test/billing.test.ts#rounding',
    proposal: 'Make money.rounding impossible through an API or type boundary, and keep a failing counterexample as a regression test.',
  });
});

test('the latest verdict pair controls advice and a later passing verdict resets it', () => {
  const history = [
    ...repeatedHistory(),
    passedGate('2026-01-01T00:03:00.000Z'),
    review('checks-passed', 'review-passed', '', '2026-01-01T00:04:00.000Z'),
  ];
  assert.equal(repeatedReviewAdvice(history), undefined);
  assert.equal(repeatedReviewAdvice([
    review('checks-passed', 'in-progress', repeatedNotes, '2026-01-01T00:00:00.000Z'),
    passedGate('2026-01-01T00:01:00.000Z'),
    review('checks-passed', 'in-progress', 'Invariant: other.cause', '2026-01-01T00:02:00.000Z'),
    passedGate('2026-01-01T00:03:00.000Z'),
    review('checks-passed', 'in-progress', repeatedNotes, '2026-01-01T00:04:00.000Z'),
  ]), undefined);
});

test('a later stop or merge supersedes repeated review failures', () => {
  assert.equal(repeatedReviewAdvice([
    ...repeatedHistory(),
    { at: '2026-01-01T00:03:00.000Z', from: 'checks-passed', to: 'stopped', cause: 'stop' },
  ]), undefined);
  assert.equal(repeatedReviewAdvice([
    ...repeatedHistory(),
    { at: '2026-01-01T00:03:00.000Z', from: 'review-passed', to: 'merged', cause: 'land' },
  ]), undefined);
});

test('different feature tags and absent versus present feature do not match', () => {
  assert.equal(repeatedReviewAdvice([
    review('checks-passed', 'in-progress', 'Invariant: money.rounding\nFeature: billing', '2026-01-01T00:00:00.000Z'),
    passedGate('2026-01-01T00:01:00.000Z'),
    review('checks-passed', 'in-progress', 'Invariant: money.rounding\nFeature: checkout', '2026-01-01T00:02:00.000Z'),
  ]), undefined);
  assert.equal(repeatedReviewAdvice([
    review('checks-passed', 'in-progress', 'Invariant: money.rounding', '2026-01-01T00:00:00.000Z'),
    passedGate('2026-01-01T00:01:00.000Z'),
    review('checks-passed', 'in-progress', 'Invariant: money.rounding\nFeature: billing', '2026-01-01T00:02:00.000Z'),
  ]), undefined);
});

test('trailer field names are case-insensitive and invariant values are case-sensitive', () => {
  assert.equal(repeatedReviewAdvice([
    review('checks-passed', 'in-progress', 'INVARIANT: money.rounding\nfeature: billing', '2026-01-01T00:00:00.000Z'),
    passedGate('2026-01-01T00:01:00.000Z'),
    review('checks-passed', 'in-progress', 'Invariant: money.rounding\nFeature: billing', '2026-01-01T00:02:00.000Z'),
  ])?.invariant, 'money.rounding');
  assert.equal(repeatedReviewAdvice([
    review('checks-passed', 'in-progress', 'Invariant: money.rounding\nFeature: billing', '2026-01-01T00:00:00.000Z'),
    passedGate('2026-01-01T00:01:00.000Z'),
    review('checks-passed', 'in-progress', 'Invariant: Money.rounding\nFeature: billing', '2026-01-01T00:02:00.000Z'),
  ]), undefined);
});

test('replayed verdict events and missing intervening passing gates are rejected', () => {
  const first = review('checks-passed', 'in-progress', repeatedNotes, '2026-01-01T00:00:00.000Z');
  assert.equal(repeatedReviewAdvice([first, passedGate('2026-01-01T00:01:00.000Z'), first]), undefined);
  assert.equal(repeatedReviewAdvice([
    review('checks-passed', 'in-progress', repeatedNotes, '2026-01-01T00:00:00.000Z'),
    review('checks-passed', 'in-progress', repeatedNotes, '2026-01-01T00:02:00.000Z'),
  ]), undefined);
});

test('empty or ambiguous invariant, feature, and repro notes are rejected', () => {
  for (const note of [
    '',
    'Invariant: ',
    'Invariant: one\nInvariant: two',
    'Invariant: one\nINVARIANT: one',
    'Invariant: one\nFeature: a\nfeature: a',
    'Invariant: one\nFeature: a\nFeature: b',
    'Invariant: one\nRepro: a\nREPRO: a',
  ]) assert.equal(repeatedReviewAdvice(repeatedHistory(note)), undefined, note);
});

test('the latest valid repro is used and missing repro asks for a specific counterexample', () => {
  const history = [
    review('checks-passed', 'in-progress', 'Invariant: money.rounding\nRepro: old-repro', '2026-01-01T00:00:00.000Z'),
    passedGate('2026-01-01T00:01:00.000Z'),
    review('checks-passed', 'in-progress', 'Invariant: money.rounding\nRepro: latest-repro', '2026-01-01T00:02:00.000Z'),
  ];
  assert.equal(repeatedReviewAdvice(history)?.counterexample, 'latest-repro');
  const olderRepro = [
    review('checks-passed', 'in-progress', 'Invariant: money.rounding\nRepro: older-valid-repro', '2026-01-01T00:00:00.000Z'),
    passedGate('2026-01-01T00:01:00.000Z'),
    review('checks-passed', 'in-progress', 'Invariant: money.rounding\nRepro: ', '2026-01-01T00:02:00.000Z'),
  ];
  assert.equal(repeatedReviewAdvice(olderRepro)?.counterexample, 'older-valid-repro');
  const withoutRepro = repeatedHistory('Invariant: money.rounding');
  assert.equal(repeatedReviewAdvice(withoutRepro)?.counterexample, 'Capture the violating case for money.rounding.');
});

test('advice does not mutate frozen input events or the history', () => {
  const history = Object.freeze(repeatedHistory().map((event) => Object.freeze(event)));
  assert.ok(repeatedReviewAdvice(history));
  assert.equal(history.length, 3);
  assert.equal(history[0]?.note, repeatedNotes);
});
