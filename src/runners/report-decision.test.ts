import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestExecutionEvidence, TestExecutionFormat } from '../types.js';
import { decideTestExecution, type ExecutionReport, type ParsedReports } from './report-decision.js';
import type { CompleteCounts } from './report-counts.js';

function counts(passed: number, failed: number, skipped: number, cancelled: number): CompleteCounts {
  return { total: passed + failed + skipped + cancelled, passed, failed, skipped, cancelled };
}

function report(format: TestExecutionFormat, values: CompleteCounts, positiveProof: boolean): ExecutionReport {
  return { format, counts: values, positiveProof };
}

const pass = counts(2, 0, 1, 0);
const fail = counts(1, 1, 0, 0);
const cancel = counts(1, 0, 0, 1);
const zero = counts(0, 0, 0, 0);
const skip = counts(0, 0, 2, 0);

interface Row {
  readonly name: string;
  readonly reports: readonly ExecutionReport[];
  readonly malformed?: true;
  readonly clean: TestExecutionEvidence;
  readonly nonzero: TestExecutionEvidence;
}

const unknown: TestExecutionEvidence = { status: 'unknown' };
const failure: TestExecutionEvidence = { status: 'failure' };

function same(
  name: string,
  reports: readonly ExecutionReport[],
  expected: TestExecutionEvidence,
): Row {
  return { name, reports, clean: expected, nonzero: expected };
}

const rows: readonly Row[] = [
  { name: 'no reports', reports: [], clean: unknown, nonzero: failure },
  { name: 'only malformed output', reports: [], malformed: true, clean: unknown, nonzero: failure },
  {
    name: 'proven pass',
    reports: [report('tap', pass, true)],
    clean: { status: 'success', format: 'tap', ...pass },
    nonzero: { status: 'failure', format: 'tap', ...pass },
  },
  {
    name: 'positive counts without proof',
    reports: [report('jest', pass, false)],
    clean: { status: 'unknown', format: 'jest', ...pass },
    nonzero: { status: 'failure', format: 'jest', ...pass },
  },
  same('zero tests', [report('tap', zero, false)], { status: 'not-run', format: 'tap', ...zero }),
  same('proven zero tests', [report('tap', zero, true)], { status: 'not-run', format: 'tap', ...zero }),
  same('only skipped', [report('vitest', skip, false)], { status: 'skipped', format: 'vitest', ...skip }),
  same('proven only skipped', [report('vitest', skip, true)], { status: 'skipped', format: 'vitest', ...skip }),
  same('a failed test', [report('tap', fail, false)], { status: 'failure', format: 'tap', ...fail }),
  same('a cancelled test', [report('node-spec', cancel, true)], { status: 'failure', format: 'node-spec', ...cancel }),
  {
    ...same('a failed test beside malformed output', [report('tap', fail, true)], { status: 'failure', format: 'tap', ...fail }),
    malformed: true,
  },
  {
    ...same('a cancelled test beside malformed output', [report('jest', cancel, false)], { status: 'failure', format: 'jest', ...cancel }),
    malformed: true,
  },
  { name: 'proven pass beside malformed output', reports: [report('tap', pass, true)], malformed: true, clean: unknown, nonzero: failure },
  { name: 'zero tests beside malformed output', reports: [report('tap', zero, false)], malformed: true, clean: unknown, nonzero: failure },
  {
    name: 'repeated report with mixed proof',
    reports: [report('tap', pass, false), report('tap', pass, true)],
    clean: { status: 'success', format: 'tap', ...pass },
    nonzero: { status: 'failure', format: 'tap', ...pass },
  },
  {
    name: 'equal counts in two formats with mixed proof',
    reports: [report('tap', pass, false), report('jest', pass, true)],
    clean: { status: 'success', ...pass },
    nonzero: { status: 'failure', ...pass },
  },
  {
    name: 'equal counts in two formats without proof',
    reports: [report('tap', pass, false), report('jest', pass, false)],
    clean: { status: 'unknown', ...pass },
    nonzero: { status: 'failure', ...pass },
  },
  same('equal skipped counts in two formats', [report('tap', skip, false), report('jest', skip, false)], { status: 'skipped', ...skip }),
  same('equal zero counts in two formats', [report('tap', zero, false), report('jest', zero, false)], { status: 'not-run', ...zero }),
  same('repeated failure', [report('tap', fail, false), report('tap', fail, true)], { status: 'failure', format: 'tap', ...fail }),
  same('one failure in two formats', [report('tap', fail, false), report('jest', fail, false)], failure),
  same('a failure beside a proven pass', [report('tap', fail, false), report('tap', pass, true)], failure),
  same('a cancellation beside a proven pass', [report('jest', cancel, false), report('tap', pass, true)], failure),
  { name: 'passes that differ', reports: [report('tap', pass, true), report('tap', counts(3, 0, 1, 0), true)], clean: unknown, nonzero: failure },
  { name: 'skips that differ', reports: [report('tap', pass, true), report('tap', counts(2, 0, 2, 0), true)], clean: unknown, nonzero: failure },
  { name: 'a pass beside zero tests', reports: [report('tap', pass, true), report('jest', zero, false)], clean: unknown, nonzero: failure },
  { name: 'totals that differ', reports: [report('tap', pass, true), report('tap', { ...pass, total: 4 }, true)], clean: unknown, nonzero: failure },
  {
    name: 'a repeated pass beside a different pass',
    reports: [report('tap', pass, true), report('tap', pass, true), report('jest', counts(5, 0, 0, 0), true)],
    clean: unknown,
    nonzero: failure,
  },
];

function orders<T>(items: readonly T[]): T[][] {
  if (items.length === 0) return [[]];
  return items.flatMap((item, index) => orders(items.filter((_, other) => other !== index))
    .map((rest) => [item, ...rest]));
}

function arrangements(row: Row): [ParsedReports, ParsedReports][] {
  const repeated = row.reports.flatMap((entry) => [entry, { ...entry, counts: { ...entry.counts } }]);
  const lists = [...orders(row.reports), repeated, [...repeated].reverse()];
  return lists.flatMap((list) => Array.from({ length: list.length + 1 }, (_, split) => split)
    .flatMap((split) => {
      const stdout = list.slice(0, split);
      const stderr = list.slice(split);
      const flags = row.malformed === true
        ? [[true, false], [false, true], [true, true]] as const
        : [[false, false]] as const;
      return flags.map(([out, err]): [ParsedReports, ParsedReports] => [
        { reports: stdout, malformed: out },
        { reports: stderr, malformed: err },
      ]);
    }));
}

for (const row of rows) {
  test(`decides ${row.name} in every stream order`, () => {
    for (const [stdout, stderr] of arrangements(row)) {
      const where = JSON.stringify([stdout, stderr]);
      assert.deepEqual(decideTestExecution(0, stdout, stderr), row.clean, where);
      assert.deepEqual(decideTestExecution(1, stdout, stderr), row.nonzero, where);
    }
  });
}

test('decides many distinct reports without granting success', () => {
  const reports = Array.from({ length: 2000 }, (_, index) => report('tap', counts(index + 1, 0, 0, 0), true));
  const stdout = { reports, malformed: false };
  const stderr = { reports: [...reports].reverse(), malformed: false };
  assert.deepEqual(decideTestExecution(0, stdout, stderr), unknown);
});
