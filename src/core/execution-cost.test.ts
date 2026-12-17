import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseExecutionCost } from './execution-cost.js';

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: 'run-1',
    jobId: 'job-1',
    attempt: 1,
    phase: 'implementation',
    executionId: 'exec-1',
    source: 'harness',
    durationMs: 1500,
    model: { observed: 'model-a', harness: 'claude' },
    charge: { kind: 'measured', usd: 0.25 },
    ...overrides,
  };
}

function rejects(value: unknown): void {
  assert.throws(() => parseExecutionCost(value), { name: 'Error', message: 'Invalid execution cost' });
}

test('accepts every phase and charge variant', () => {
  for (const phase of ['implementation', 'verification', 'review', 'ci']) {
    assert.deepEqual(parseExecutionCost(row({ phase })), row({ phase }));
  }
  for (const charge of [{ kind: 'measured', usd: 2 }, { kind: 'estimated', usd: 2 }, { kind: 'missing', reason: 'not reported' }]) {
    assert.deepEqual(parseExecutionCost(row({ charge })), row({ charge }));
  }
  const unobserved = row({ model: { missing: 'runtime did not report it' } });
  assert.deepEqual(parseExecutionCost(unobserved), unobserved);
});

test('keeps explicit zero apart from a missing charge', () => {
  for (const kind of ['measured', 'estimated']) {
    assert.deepEqual(parseExecutionCost(row({ charge: { kind, usd: 0 } })).charge, { kind, usd: 0 });
  }
  assert.deepEqual(parseExecutionCost(row({ charge: { kind: 'missing', reason: 'unbilled' } })).charge, { kind: 'missing', reason: 'unbilled' });
  const zeros = parseExecutionCost(row({ attempt: -0, durationMs: 0, charge: { kind: 'measured', usd: -0 } }));
  assert.deepEqual([zeros.attempt, zeros.durationMs, zeros.charge], [0, 0, { kind: 'measured', usd: 0 }]);
});

test('rejects invalid and mixed model or charge variants', () => {
  for (const model of [
    'model-a', null, {}, { observed: '' }, { observed: ' model-a' }, { missing: '' }, { missing: 1 },
    { observed: 'model-a', missing: 'also' }, { observed: 'model-a', provider: 'x' },
  ]) rejects(row({ model }));
  for (const charge of [
    null, 0, {}, { kind: 'measured' }, { kind: 'measured', usd: -1 }, { kind: 'measured', usd: Number.NaN },
    { kind: 'estimated', usd: Number.POSITIVE_INFINITY }, { kind: 'estimated', usd: '1' }, { kind: 'free', usd: 0 },
    { kind: 'missing' }, { kind: 'missing', reason: ' ' }, { kind: 'missing', usd: 0 },
    { kind: 'missing', reason: 'x', usd: 0 }, { kind: 'measured', usd: 1, reason: 'x' }, { usd: 1, reason: 'x' },
  ]) rejects(row({ charge }));
});

test('rejects blank, untrimmed, mistyped and unsafe fields', () => {
  for (const key of ['runId', 'jobId', 'executionId', 'source']) {
    for (const value of ['', '   ', ' a', 'a\n', 7, null, undefined]) rejects(row({ [key]: value }));
  }
  for (const key of ['attempt', 'durationMs']) {
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, '1', null]) rejects(row({ [key]: value }));
  }
  for (const phase of ['CI', 'deploy', '', null]) rejects(row({ phase }));
});

test('requires exact own keys on plain JSON objects', () => {
  for (const key of Object.keys(row())) {
    const incomplete = row();
    delete incomplete[key];
    rejects(incomplete);
  }
  rejects(row({ extra: true }));
  rejects(row({ [Symbol('extra')]: true }));
  rejects(Object.defineProperty(row(), 'hidden', { value: 1 }));
  rejects(Object.defineProperty(row(), 'source', { get: () => 'harness' }));
  rejects(Object.create(row()));
  rejects(Object.assign(Object.create({}), row()));
  rejects(row({ charge: Object.create({ kind: 'measured', usd: 1 }) }));
  for (const value of [null, undefined, 'row', 1, [row()], new Map()]) rejects(value);
});

test('accepts parsed JSON and never reflects rejected input', () => {
  assert.deepEqual(parseExecutionCost(JSON.parse(JSON.stringify(row()))), row());
  assert.throws(() => parseExecutionCost(row({ secretKey: 'secret-value' })), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Invalid execution cost');
    assert.equal(error.cause, undefined);
    return true;
  });
});

test('returns a fresh value detached from the original', () => {
  const model = { observed: 'model-a', harness: 'claude' };
  const charge = { kind: 'measured', usd: 1 };
  const input = row({ model, charge });
  const parsed = parseExecutionCost(input);
  input['runId'] = 'changed';
  model.observed = 'changed';
  charge.usd = 9;
  assert.deepEqual(parsed, row({ charge: { kind: 'measured', usd: 1 } }));
});

test('rejects an observation that is not a harness and model pair', () => {
  for (const model of [
    { observed: 'model-a' }, { harness: 'claude' },
    { observed: 'model-a', harness: 'claude', missing: 'also' }, { missing: 'unreported', harness: 'claude' },
    { observed: 'model-a', missing: 'also' }, { observed: 'model-a', harness: 'claude', extra: 'x' },
    Object.defineProperty({ observed: 'model-a' }, 'harness', { value: 'claude' }),
    Object.defineProperty({ observed: 'model-a' }, 'harness', { enumerable: true, get: () => 'claude' }),
  ]) rejects(row({ model }));
});

test('rejects an unknown harness', () => {
  for (const harness of ['', 'Claude', ' claude', 'claude-code', 'cursor-agent', 'grok', 'toString', 7, null, undefined]) {
    rejects(row({ model: { observed: 'model-a', harness } }));
  }
});

test('rejects a model that is not a concrete ID', () => {
  for (const observed of [
    '', ' model-a', 'model-a ', 'sonnet', 'codex', 'claude-sonnet', 'gpt', 'auto', 'anthropic/sonnet',
    'openai/codex', 'claude-sonnet-latest', 7, null, undefined,
  ]) rejects(row({ model: { observed, harness: 'claude' } }));
});

test('keeps the exact model ID with each harness that observed it', () => {
  for (const harness of ['claude', 'cursor']) {
    const observation = row({ model: { observed: 'anthropic/Claude-Sonnet-5-5', harness } });
    assert.deepEqual(parseExecutionCost(observation), observation);
  }
});

test('keeps a missing model missing in every phase', () => {
  for (const phase of ['implementation', 'verification', 'review', 'ci']) {
    const unobserved = row({ phase, model: { missing: 'runtime did not report it' } });
    assert.deepEqual(parseExecutionCost(unobserved), unobserved);
  }
});
