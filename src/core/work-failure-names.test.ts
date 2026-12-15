import assert from 'node:assert/strict';
import test from 'node:test';
import { applyGate, createWork, decodeWorkStore, isWorkStore, reconcile } from './work.js';
import type { WorkStore } from '../types.js';

const NOW = '2026-01-01T00:00:00.000Z';
const HEAD = 'b'.repeat(40);
const BASE = 'a'.repeat(40);
const BINDING = {
  ownership: 'vega' as const,
  worktreeRoot: '/tmp/work',
  branch: 'svega/work-w1',
  baseRef: 'refs/heads/main',
  baseSha: BASE,
};
const item = createWork({ title: 'Save failed names', kind: 'change', ownerId: 'worker', binding: BINDING }, 'w1', NOW);
const inProgress = reconcile(item, {
  worktreeExists: true,
  branchHeadSha: HEAD,
  clean: true,
  remote: { available: false, reason: 'gh not found' },
}, NOW).item;
const failingItem = applyGate(inProgress, {
  passed: false,
  failure: { headSha: HEAD, failing: ['test:unit (exit 1)'], failedTests: ['case one'], ranAt: NOW },
}, NOW);
const validStore: WorkStore = { version: 1, updatedAt: NOW, nextSeq: 2, items: [failingItem] };

function storeWithFailedTests(failedTests: unknown): unknown {
  const [savedItem] = validStore.items;
  if (savedItem === undefined || savedItem.stage !== 'in-progress' || savedItem.lastGate === undefined) {
    throw new Error('expected an in-progress item with a failed gate');
  }
  return {
    ...validStore,
    items: [{ ...savedItem, lastGate: { ...savedItem.lastGate, failedTests } }],
  };
}

function storeWithoutFailedTests(): unknown {
  const [savedItem] = validStore.items;
  if (savedItem === undefined || savedItem.stage !== 'in-progress' || savedItem.lastGate === undefined) {
    throw new Error('expected an in-progress item with a failed gate');
  }
  const { failedTests: _failedTests, ...lastGate } = savedItem.lastGate;
  return { ...validStore, items: [{ ...savedItem, lastGate }] };
}

test('work store preserves valid failed test names through JSON roundtrip', () => {
  const names = ['', '  ', 'duplicate', 'duplicate', '😀'.repeat(200)];
  const store = storeWithFailedTests(names);
  const serialized = JSON.parse(JSON.stringify(store)) as unknown;
  assert.equal(isWorkStore(serialized), true);
  const decoded = decodeWorkStore(serialized);
  assert.deepEqual(decoded?.items[0]?.stage === 'in-progress' ? decoded.items[0].lastGate?.failedTests : undefined, names);
});

test('work store keeps old failed gates without failed test names', () => {
  const serialized = JSON.parse(JSON.stringify(storeWithoutFailedTests())) as unknown;
  assert.equal(isWorkStore(serialized), true);
  const decoded = decodeWorkStore(serialized);
  assert.equal(decoded?.items[0]?.stage === 'in-progress' ? 'failedTests' in (decoded.items[0].lastGate ?? {}) : false, false);
});

test('work store accepts an empty failed test list', () => {
  const serialized = JSON.parse(JSON.stringify(storeWithFailedTests([]))) as unknown;
  assert.equal(isWorkStore(serialized), true);
  const decoded = decodeWorkStore(serialized);
  assert.deepEqual(decoded?.items[0]?.stage === 'in-progress' ? decoded.items[0].lastGate?.failedTests : undefined, []);
});

test('work store rejects malformed saved failed test names', () => {
  const tooMany = Array.from({ length: 21 }, (_, index) => `case ${index}`);
  const tooLong = '😀'.repeat(201);
  const sparse: string[] = [];
  sparse.length = 1;
  const malformed: readonly unknown[] = [null, 'case', ['case', null], sparse, tooMany, ['case', tooLong]];

  for (const names of malformed) {
    const store = storeWithFailedTests(names);
    assert.equal(isWorkStore(store), false);
    assert.equal(decodeWorkStore(store), undefined);
  }
});
