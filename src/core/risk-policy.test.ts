import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateLandingRisk, isDocumentationOnly, type LandingRiskInput } from './risk-policy.js';

test('recognizes root documentation and Markdown directly or deeply under docs', () => {
  assert.equal(isDocumentationOnly(['README.md']), true);
  const paths = ['README.ja.md', 'CHANGELOG.md', 'docs/guide.md', 'docs/ja/start here.md'];
  assert.equal(isDocumentationOnly(paths), true);
});

test('rejects empty and mixed diffs even when the first file is documentation', () => {
  assert.equal(isDocumentationOnly([]), false);
  for (const file of ['src/app.ts', 'docs/script.js', 'AGENTS.md', 'src/README.md', 'guides/page.md']) {
    assert.equal(isDocumentationOnly(['README.md', file]), false, file);
  }
});

test('matches literal documentation paths without trimming or folding case', () => {
  for (const file of ['readme.md', 'Docs/guide.md', 'docs/guide.MD', ' README.md', 'docs/guide.md ']) {
    assert.equal(isDocumentationOnly([file]), false, file);
  }
});

test('rejects noncanonical or ambiguous documentation paths', () => {
  const paths = [
    '', '/README.md', 'C:/docs/guide.md', './README.md', 'docs//guide.md', 'docs/./guide.md',
    'docs/../AGENTS.md', 'docs/guide\0.md', 'docs\\guide.md', 'docs/nested\\guide.md',
  ];
  for (const file of paths) assert.equal(isDocumentationOnly([file]), false, file);
});

function input(overrides: Partial<LandingRiskInput> = {}): LandingRiskInput {
  return {
    changedFiles: ['src/app.ts', 'src/app.test.ts'],
    addedLines: 10,
    deletedLines: 5,
    testsChanged: true,
    lockfileChanged: false,
    protectedPathHits: [],
    gateLoosening: [],
    ...overrides,
  };
}

function classify(overrides: Partial<LandingRiskInput> = {}): string {
  const { tier, decision } = evaluateLandingRisk(input(overrides));
  return `${tier}/${decision}`;
}

test('auto-merges a small tested change', () => {
  assert.equal(classify(), 'low/auto-merge');
});

test('auto-merges untested changes to safe docs only', () => {
  const changedFiles = ['README.md', 'docs/guide.md', './README.ja.md', 'docs\\nested\\page.md', 'CHANGELOG.md'];
  assert.equal(classify({ changedFiles, testsChanged: false }), 'low/auto-merge');
});

test('routes agent instruction files to human review', () => {
  const files = [
    'AGENTS.md',
    'AGENTS.override.md',
    'CLAUDE.md',
    '.github/agents/a.agent.md',
    'skills/svega/SKILL.md',
  ];
  for (const file of files) {
    assert.equal(classify({ changedFiles: ['README.md', file], testsChanged: false }), 'medium/human-review', file);
  }
});

test('replaces the default safe doc patterns with the configured ones', () => {
  const safeDocPatterns = ['guides/*.md'];
  assert.equal(classify({ changedFiles: ['guides/a.md'], testsChanged: false, safeDocPatterns }), 'low/auto-merge');
  assert.equal(classify({ changedFiles: ['README.md'], testsChanged: false, safeDocPatterns }), 'medium/human-review');
});

test('routes an empty diff to human review', () => {
  assert.equal(classify({ changedFiles: [] }), 'medium/human-review');
});

test('routes a lockfile change to human review', () => {
  assert.equal(classify({ lockfileChanged: true }), 'medium/human-review');
});

test('routes a protected path hit to high-tier human review', () => {
  assert.equal(classify({ protectedPathHits: ['infra/main.tf'] }), 'high/human-review');
});

test('blocks gate loosening', () => {
  const gateLoosening = [{ kind: 'deleted-test', file: 'src/app.test.ts', detail: 'removed' }] as const;
  assert.equal(classify({ gateLoosening }), 'high/block');
  assert.equal(classify({ gateLoosening, changedFiles: [] }), 'high/block');
});

test('applies file count limits at the boundary', () => {
  const files = (count: number) => Array.from({ length: count }, (_, index) => `src/file-${index}.ts`);
  assert.equal(classify({ changedFiles: files(10) }), 'low/auto-merge');
  assert.equal(classify({ changedFiles: files(11) }), 'medium/human-review');
  assert.equal(classify({ changedFiles: files(3), maxAutoMergeFiles: 2 }), 'medium/human-review');
});

test('applies changed line limits to added plus deleted lines at the boundary', () => {
  assert.equal(classify({ addedLines: 200, deletedLines: 100 }), 'low/auto-merge');
  assert.equal(classify({ addedLines: 200, deletedLines: 101 }), 'medium/human-review');
  assert.equal(classify({ addedLines: 2, deletedLines: 1, maxAutoMergeLines: 2 }), 'medium/human-review');
});

test('reports every applicable reason in a stable order', () => {
  const verdict = evaluateLandingRisk(input({
    testsChanged: false,
    lockfileChanged: true,
    protectedPathHits: ['infra/main.tf'],
    addedLines: 400,
    gateLoosening: [{ kind: 'new-suppression', file: 'src/app.ts', detail: 'added' }],
    maxAutoMergeFiles: 1,
  }));
  assert.deepEqual(verdict.reasons, [
    'gate loosening detected: new-suppression in src/app.ts',
    'protected paths changed: infra/main.tf',
    'lockfile changed',
    '2 changed files exceed the auto-merge limit of 1',
    '405 changed lines exceed the auto-merge limit of 300',
    'non-doc change without test changes',
  ]);
});

test('rejects invalid line counts', () => {
  for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => evaluateLandingRisk(input({ addedLines: value })), /addedLines/);
    assert.throws(() => evaluateLandingRisk(input({ deletedLines: value })), /deletedLines/);
  }
});
