import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ExceptionTarget, GateFailure, GateProof, WorkItem, WorkStore } from '../types.js';
import { defaultWorkStorePath, loadWorkStore, updateWorkStore } from './work.js';

const NOW = '2026-01-01T00:00:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);

const target: ExceptionTarget = {
  taskId: 'task-1',
  ownerId: 'ana',
  baseSha: BASE,
  headSha: HEAD,
  treeSha: 'd'.repeat(40),
  policyHash: 'e'.repeat(64),
  ruleId: 'ts/no-non-null-assertion',
  file: 'src/a dir ü/index.ts',
  line: 3,
  column: 7,
};

const failure: GateFailure = { headSha: HEAD, failing: ['policy: 1 blocking finding'], ranAt: NOW };

const proof: GateProof = {
  headSha: HEAD,
  treeSha: target.treeSha,
  baseSha: BASE,
  policyHash: target.policyHash,
  summary: 'policy:pass',
  checks: [{ tool: 'policy', status: 'pass' }],
  ranAt: NOW,
};

const core = {
  id: 'task-1',
  title: 'Add flag',
  ownerId: 'ana',
  binding: { ownership: 'vega', worktreeRoot: '/repo', branch: 'topic', baseRef: 'main', baseSha: BASE },
  kind: 'change',
  rebases: 0,
  failedVerdicts: 0,
  reproAttempts: 0,
  createdAt: NOW,
  updatedAt: NOW,
  history: [],
} as const;

function failedItem(lastGate: unknown): unknown {
  return { ...core, stage: 'in-progress', lastGate };
}

function storeWith(item: unknown): unknown {
  return { version: 1, updatedAt: NOW, nextSeq: 2, items: [item] };
}

function storeFile(t: TestContext, item: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'svega-work-exception-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = defaultWorkStorePath(dir);
  writeFileSync(path, JSON.stringify(storeWith(item)));
  return path;
}

async function assertRejected(t: TestContext, item: unknown, label: string): Promise<void> {
  await assert.rejects(() => loadWorkStore(storeFile(t, item)), /Invalid work store:/, label);
}

test('a failure bound to its task and check version survives the read boundary', async (t) => {
  const item = failedItem({ ...failure, exceptionTarget: target });
  assert.deepEqual(await loadWorkStore(storeFile(t, item)), storeWith(item));
});

test('failure records without an exception target stay loadable', async (t) => {
  const unrelated: GateFailure = { headSha: OTHER, failing: ['tsc: 2 blocking findings'], failedTests: ['a'], ranAt: NOW };
  for (const lastGate of [failure, unrelated]) {
    const item = failedItem(lastGate);
    assert.deepEqual(await loadWorkStore(storeFile(t, item)), storeWith(item));
  }
});

test('a target that disagrees with its task or failure is rejected', async (t) => {
  const changes: Partial<ExceptionTarget>[] = [
    { taskId: 'task-2' },
    { ownerId: 'ben' },
    { baseSha: OTHER },
    { headSha: OTHER },
  ];
  for (const change of changes) {
    const item = failedItem({ ...failure, exceptionTarget: { ...target, ...change } });
    await assertRejected(t, item, JSON.stringify(change));
  }
  await assertRejected(t, failedItem({ ...failure, headSha: OTHER, exceptionTarget: target }), 'failure head');
});

test('a legacy task identifier is not guessed to match a target', async (t) => {
  const item = { ...core, id: 'w1', stage: 'in-progress', lastGate: { ...failure, exceptionTarget: target } };
  await assertRejected(t, item, 'w1');
});

test('an explicit malformed target is rejected', async (t) => {
  const { column: _column, ...partial } = target;
  const malformed: readonly unknown[] = [
    null,
    false,
    '',
    [],
    {},
    [target],
    partial,
    { ...target, extra: true },
    { ...target, line: '3' },
    { ...target, column: 0 },
    { ...target, ruleId: 'ts/no-explicit-any' },
    { ...target, file: '../index.ts' },
    { ...target, treeSha: 'short' },
    { ...target, exceptionTarget: target },
  ];
  for (const exceptionTarget of malformed) {
    await assertRejected(t, failedItem({ ...failure, exceptionTarget }), JSON.stringify(exceptionTarget));
  }
});

test('a successful gate cannot carry an exception target in any stage', async (t) => {
  const gate = { ...proof, exceptionTarget: target };
  const verdict = { prRef: 'work:task-1', verifierId: 'ben', decision: 'pass', headSha: HEAD, patchId: 'p', recordedAt: NOW };
  const landing = { prNumber: 1, mode: 'full', mergedAt: NOW };
  const items: readonly unknown[] = [
    { ...core, stage: 'checks-passed', gate },
    { ...core, stage: 'review-passed', gate, verdict },
    { ...core, stage: 'merged', gate, verdict, landing },
    { ...core, stage: 'checks-passed', gate: { ...proof, exceptionTarget: null } },
  ];
  for (const item of items) await assertRejected(t, item, JSON.stringify(item));
  const clean: readonly unknown[] = [
    { ...core, stage: 'checks-passed', gate: proof },
    { ...core, stage: 'merged', gate: proof, verdict, landing },
  ];
  for (const item of clean) {
    assert.deepEqual(await loadWorkStore(storeFile(t, item)), storeWith(item));
  }
});

test('a mismatched target is never written over the stored failure', async (t) => {
  const path = storeFile(t, failedItem(failure));
  const stored = await loadWorkStore(path);
  const item: WorkItem = {
    ...core,
    stage: 'in-progress',
    lastGate: { ...failure, exceptionTarget: { ...target, ownerId: 'ben' } },
  };
  await assert.rejects(
    () => updateWorkStore(path, (store: WorkStore) => ({ store: { ...store, items: [item] }, result: undefined })),
    /Invalid work store:/,
  );
  assert.deepEqual(await loadWorkStore(path), stored);
});
