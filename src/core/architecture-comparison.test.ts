import assert from 'node:assert/strict';
import test from 'node:test';
import { compareArchitectureReports } from './architecture-comparison.js';
import type { ArchitectureFinding } from './architecture-ratchet.js';
import type { ArchitectureSnapshotReport } from './architecture-report.js';

function finding(overrides: Partial<ArchitectureFinding> = {}): ArchitectureFinding {
  return {
    ruleId: 'architecture/forbidden-edge',
    file: 'src/a.ts',
    line: 1,
    column: 1,
    message: 'a may not import b',
    fixHint: 'remove the import',
    introduced: true,
    ...overrides,
  };
}

function report(overrides: Partial<ArchitectureSnapshotReport> = {}): ArchitectureSnapshotReport {
  return { findings: [], proposals: [], modules: [], migrationPreview: [], sourceFiles: 0, ...overrides };
}

function compare(base: ArchitectureSnapshotReport, head: ArchitectureSnapshotReport) {
  return compareArchitectureReports('base-sha', 'head-sha', base, head);
}

test('compareArchitectureReports fails on a new finding and blocks only that one', () => {
  const added = finding({ file: 'src/new.ts' });
  const result = compare(report({ findings: [finding()] }), report({ findings: [finding(), added] }));
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.findings, [finding({ introduced: false }), added]);
  assert.deepEqual(result.blocking, [added]);
});

test('compareArchitectureReports passes when every head finding is inherited', () => {
  const result = compare(report({ findings: [finding()] }), report({ findings: [finding()] }));
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.findings, [finding({ introduced: false })]);
  assert.deepEqual(result.blocking, []);
});

test('compareArchitectureReports blocks only the duplicates beyond the base count', () => {
  const head = [finding({ line: 1 }), finding({ line: 2 }), finding({ line: 3 })];
  const result = compare(report({ findings: [finding(), finding()] }), report({ findings: head }));
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.blocking, [finding({ line: 3 })]);
});

test('compareArchitectureReports inherits a moved finding and keeps the head location', () => {
  const moved = finding({ line: 40, column: 7 });
  const result = compare(report({ findings: [finding()] }), report({ findings: [moved] }));
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.findings, [{ ...moved, introduced: false }]);
});

test('compareArchitectureReports does not block on proposals or migration edits', () => {
  const head = report({
    proposals: [{ kind: 'unreferenced-export', file: 'src/a.ts', line: 1, column: 1, message: 'unused', suggestion: 'delete' }],
    migrationPreview: [{ file: 'src/a.ts', line: 1, column: 1, start: 0, end: 1, oldText: 'a', newText: 'b' }],
  });
  const result = compare(report(), head);
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.blocking, []);
  assert.deepEqual(result.proposals, head.proposals);
});

test('compareArchitectureReports takes commit ids from arguments and metadata from head', () => {
  const summary = { id: 'core', root: 'src/core', files: 2, exports: 3, dependsOn: ['types'] };
  const head = report({ modules: [summary], sourceFiles: 2 });
  const base = report({
    modules: [{ ...summary, id: 'old' }],
    proposals: [{ kind: 'duplicate-function', file: 'src/old.ts', line: 1, column: 1, message: 'old', suggestion: 'old' }],
    migrationPreview: [{ file: 'src/old.ts', line: 1, column: 1, start: 0, end: 1, oldText: 'a', newText: 'b' }],
    sourceFiles: 9,
  });
  assert.deepEqual(compare(base, head), {
    status: 'pass',
    baseSha: 'base-sha',
    headSha: 'head-sha',
    findings: [],
    blocking: [],
    modules: head.modules,
    proposals: [],
    migrationPreview: [],
    sourceFiles: 2,
  });
});

test('compareArchitectureReports does not mutate its inputs', () => {
  const base = report({ findings: [finding()] });
  const head = report({ findings: [finding(), finding({ file: 'src/new.ts', introduced: false })] });
  const before = structuredClone({ base, head });
  compare(base, head);
  assert.deepEqual({ base, head }, before);
});
