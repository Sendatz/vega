import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChangedScope, GateTool, RawCheckOutput } from '../types.js';
import { isExercisingCheckEvidence, isStaticCheckTool } from './check-evidence.js';
import { applyRatchet } from './ratchet.js';

const staticTools: readonly GateTool[] = [
  'tsc', 'vue-tsc', 'js-syntax', 'eslint', 'policy', 'suppression', 'pattern', 'depcruise', 'flutter', 'terraform',
];
const testTools: readonly GateTool[] = ['jest', 'vitest', 'node-test', 'generic-test'];

test('static tools never count as exercise, even when marked exercise', () => {
  for (const tool of staticTools) {
    assert.equal(isStaticCheckTool(tool), true, tool);
    assert.equal(isExercisingCheckEvidence(tool), false, tool);
    assert.equal(isExercisingCheckEvidence(tool, 'exercise'), false, tool);
    assert.equal(isExercisingCheckEvidence(tool, 'static'), false, tool);
  }
});

test('test tools count as exercise unless marked static', () => {
  for (const tool of testTools) {
    assert.equal(isStaticCheckTool(tool), false, tool);
    assert.equal(isExercisingCheckEvidence(tool), true, tool);
    assert.equal(isExercisingCheckEvidence(tool, 'exercise'), true, tool);
    assert.equal(isExercisingCheckEvidence(tool, 'static'), false, tool);
  }
});

test('custom checks count as exercise only when marked exercise', () => {
  assert.equal(isStaticCheckTool('custom'), false);
  assert.equal(isExercisingCheckEvidence('custom'), false);
  assert.equal(isExercisingCheckEvidence('custom', 'static'), false);
  assert.equal(isExercisingCheckEvidence('custom', 'exercise'), true);
});

const scope: ChangedScope = {
  baseRef: 'HEAD',
  baseSha: '123abc',
  changedFiles: ['src/sample.ts'],
  changedLines: new Map([['src/sample.ts', [{ start: 1, end: 1 }]]]),
};

const output: RawCheckOutput = {
  tool: 'custom', mode: 'diff-lines', durationMs: 5, findings: [], command: 'check',
};

const outcomes = [
  { status: 'pass', raw: output },
  {
    status: 'fail',
    raw: {
      ...output,
      findings: [{ tool: 'custom', severity: 'error', ruleId: 'r', file: 'src/sample.ts', line: 1, message: 'm' }],
    },
  },
  { status: 'skip', raw: { ...output, skip: { kind: 'no-input', reason: 'nothing to run' } } },
  { status: 'error', raw: { ...output, error: 'crashed' } },
] as const satisfies readonly { readonly status: string; readonly raw: RawCheckOutput }[];

test('ratcheting preserves check identity, evidence, and execution for every status', () => {
  for (const { status, raw } of outcomes) {
    for (const [evidence, execution] of [['exercise', 'success'], ['static', 'failure'], ['exercise', 'not-run']] as const) {
      const result = applyRatchet({ ...raw, customCheckId: 'smoke', evidence, execution }, scope);
      assert.equal(result.status, status);
      assert.equal(result.customCheckId, 'smoke', status);
      assert.equal(result.evidence, evidence, status);
      assert.equal(result.execution, execution, status);
    }
  }
});

test('ratcheting does not add check identity, evidence, or execution keys that were absent', () => {
  for (const { status, raw } of outcomes) {
    const result = applyRatchet(raw, scope);
    assert.equal(result.status, status);
    for (const key of ['customCheckId', 'evidence', 'execution']) {
      assert.equal(Object.hasOwn(result, key), false, `${status} ${key}`);
    }
  }
});
