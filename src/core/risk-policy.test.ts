import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateLandingRisk, type LandingRiskInput } from './risk-policy.js';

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
