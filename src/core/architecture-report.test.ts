import assert from 'node:assert/strict';
import test from 'node:test';
import { buildArchitectureReport } from './architecture-report.js';

type Input = Parameters<typeof buildArchitectureReport>[0];
type Location = { readonly file: string; readonly line: number; readonly column: number };

const scrambled: readonly (Location & { readonly tag: string })[] = Object.freeze([
  { file: 'src/a.ts', line: 10, column: 1, tag: 'a-line10' },
  { file: 'src/a.ts', line: 2, column: 10, tag: 'a-column10' },
  { file: 'src/b.ts', line: 1, column: 1, tag: 'tie-first' },
  { file: 'src/a.ts', line: 2, column: 2, tag: 'a-column2' },
  { file: 'src/a-b.ts', line: 1, column: 1, tag: 'hyphen' },
  { file: 'src/B.ts', line: 50, column: 1, tag: 'uppercase' },
  { file: 'src/b.ts', line: 1, column: 1, tag: 'tie-second' },
].map((entry) => Object.freeze(entry)));

const orderedTags = ['uppercase', 'hyphen', 'a-column2', 'a-column10', 'a-line10', 'tie-first', 'tie-second'];

function input(overrides: Partial<Input> = {}): Input {
  return Object.freeze({
    findings: Object.freeze([]),
    proposals: Object.freeze([]),
    modules: Object.freeze([]),
    migrationPreview: Object.freeze([]),
    sourceFiles: 0,
    ...overrides,
  });
}

const findings: Input['findings'] = Object.freeze(scrambled.map(({ file, line, column, tag }) => Object.freeze({
  ruleId: 'architecture/forbidden-edge' as const,
  file,
  line,
  column,
  message: tag,
  fixHint: 'remove the import',
})));

const proposals: Input['proposals'] = Object.freeze(scrambled.map(({ file, line, column, tag }) => Object.freeze({
  kind: 'unreferenced-export' as const,
  file,
  line,
  column,
  message: tag,
  suggestion: 'remove the export',
})));

const edits: Input['migrationPreview'] = Object.freeze(scrambled.map(({ file, line, column, tag }) => Object.freeze({
  file,
  line,
  column,
  start: 0,
  end: tag.length,
  oldText: tag,
  newText: 'replacement',
})));

test('buildArchitectureReport orders findings and marks each as introduced', () => {
  const report = buildArchitectureReport(input({ findings }));

  assert.deepEqual(report.findings.map((entry) => entry.message), orderedTags);
  assert.deepEqual(report.findings.map((entry) => entry.introduced), orderedTags.map(() => true));
  assert.deepEqual(report.findings[0], { ...findings[5], introduced: true });
  assert.deepEqual(findings.map((entry) => entry.message), scrambled.map((entry) => entry.tag));
});

test('buildArchitectureReport orders proposals by location and keeps tied input order', () => {
  const report = buildArchitectureReport(input({ proposals }));

  assert.deepEqual(report.proposals.map((entry) => entry.message), orderedTags);
  assert.notEqual(report.proposals, proposals);
  assert.deepEqual(proposals.map((entry) => entry.message), scrambled.map((entry) => entry.tag));
});

test('buildArchitectureReport orders the migration preview by location', () => {
  const report = buildArchitectureReport(input({ migrationPreview: edits }));

  assert.deepEqual(report.migrationPreview.map((entry) => entry.oldText), orderedTags);
  assert.notEqual(report.migrationPreview, edits);
  assert.deepEqual(edits.map((entry) => entry.oldText), scrambled.map((entry) => entry.tag));
});

test('buildArchitectureReport keeps policy module order and the source file count', () => {
  const modules: Input['modules'] = Object.freeze([
    Object.freeze({ id: 'zeta', root: 'src/zeta', files: 2, exports: 10, dependsOn: Object.freeze(['alpha']) }),
    Object.freeze({ id: 'alpha', root: 'src/alpha', files: 0, exports: 0, dependsOn: Object.freeze([]) }),
  ]);

  const report = buildArchitectureReport(input({ modules, sourceFiles: 7 }));

  assert.deepEqual(report.modules, modules);
  assert.equal(report.sourceFiles, 7);
});

test('buildArchitectureReport returns an empty report for empty inputs', () => {
  assert.deepEqual(buildArchitectureReport(input()), {
    findings: [],
    proposals: [],
    modules: [],
    migrationPreview: [],
    sourceFiles: 0,
  });
});
