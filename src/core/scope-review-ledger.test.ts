import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from './cache.js';
import type { ScopeReviewRecord } from './scope-review-record.js';
import {
  applyGate, createWork, defaultWorkStorePath, gateScopeReview, loadWorkStore, reconcile, updateWorkStore, withScopeReview,
} from './work.js';
import type { GateProof } from '../types.js';

const T0 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-01T02:00:00.000Z';
const T3 = '2026-01-01T03:00:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const POLICY = '3'.repeat(64);
const PROOF: GateProof = {
  headSha: HEAD, treeSha: 'd'.repeat(40), baseSha: BASE, policyHash: POLICY, summary: 'tsc:pass',
  checks: [{ tool: 'tsc', status: 'pass' }], ranAt: T2,
};
const RECORD: ScopeReviewRecord = { baseSha: BASE, headSha: HEAD, policyHash: POLICY, maxDiffLines: 400, changedLineCount: 401 };

function building() {
  const framed = createWork({
    title: 'Add flag', kind: 'change', ownerId: 'ana', contract: 'prints flag',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/work-w1', branch: 'svega/work-w1', baseRef: 'refs/heads/main', baseSha: BASE },
  }, 'task-1', T0);
  return reconcile(framed, { worktreeExists: true, branchHeadSha: HEAD, clean: true, remote: { available: false, reason: 'gh not found' } }, T2).item;
}

async function storePath(t: test.TestContext): Promise<string> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const dir = mkdtempSync(join(cacheRoot, 'scope-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return defaultWorkStorePath(dir);
}

async function save(path: string, gate: GateProof) {
  const item = applyGate(building(), { passed: true, proof: gate }, T3);
  await updateWorkStore(path, (store) => ({ store: { ...store, updatedAt: T3, nextSeq: 2, items: [item] }, result: undefined }));
  return item;
}

test('L1 no record leaves the proof unchanged and adds no field', () => {
  const proof = withScopeReview(PROOF, undefined);
  assert.equal(proof, PROOF);
  assert.equal('scopeReview' in proof, false);
  assert.equal(gateScopeReview(proof), undefined);
});

test('L2 a record is added without changing the original proof', () => {
  const proof = withScopeReview(PROOF, RECORD);
  assert.deepEqual(proof, { ...PROOF, scopeReview: RECORD });
  assert.equal('scopeReview' in PROOF, false);
  assert.deepEqual(gateScopeReview(proof), RECORD);
});

test('L3 a record for another base, head or rule hash is refused', () => {
  for (const other of [{ baseSha: 'c'.repeat(40) }, { headSha: 'c'.repeat(40) }, { policyHash: '4'.repeat(64) }, { headSha: HEAD.toUpperCase() }]) {
    assert.throws(() => withScopeReview(PROOF, { ...RECORD, ...other }), /^Error: Scope review belongs to another gate\.$/, JSON.stringify(other));
  }
});

test('L4 the record survives saving and reloading the work store', async (t) => {
  const path = await storePath(t);
  const item = await save(path, withScopeReview(PROOF, RECORD));
  const [loaded] = (await loadWorkStore(path)).items;
  assert.deepEqual(loaded, item);
  assert.ok(loaded !== undefined && 'gate' in loaded && loaded.gate !== undefined);
  assert.deepEqual(gateScopeReview(loaded.gate), RECORD);
});

test('L5 an old work store without the field still loads', async (t) => {
  const path = await storePath(t);
  const item = applyGate(building(), { passed: true, proof: PROOF }, T3);
  const legacy = { version: 1, updatedAt: T3, nextSeq: 2, items: [item] };
  writeFileSync(path, JSON.stringify(legacy));
  const loaded = await loadWorkStore(path);
  assert.deepEqual(loaded, legacy);
  const [first] = loaded.items;
  assert.ok(first !== undefined && 'gate' in first && first.gate !== undefined);
  assert.equal(gateScopeReview(first.gate), undefined);
});

test('L6 malformed saved records make the store invalid', async (t) => {
  const invalid: readonly unknown[] = [
    null, [], {}, 'x',
    { ...RECORD, baseSha: ' ' }, { ...RECORD, headSha: undefined }, { ...RECORD, policyHash: 3 },
    { ...RECORD, maxDiffLines: 0 }, { ...RECORD, maxDiffLines: 1.5 }, { ...RECORD, maxDiffLines: '400' },
    { ...RECORD, changedLineCount: 400 }, { ...RECORD, changedLineCount: 399 }, { ...RECORD, changedLineCount: -1 },
    { ...RECORD, changedLineCount: Number.MAX_SAFE_INTEGER + 2, maxDiffLines: Number.MAX_SAFE_INTEGER },
  ];
  for (const scopeReview of invalid) {
    await t.test(JSON.stringify(scopeReview) ?? 'undefined', async (subtest) => {
      const path = await storePath(subtest);
      const item = applyGate(building(), { passed: true, proof: PROOF }, T3);
      writeFileSync(path, JSON.stringify({ version: 1, updatedAt: T3, nextSeq: 2, items: [{ ...item, gate: { ...PROOF, scopeReview } }] }));
      await assert.rejects(loadWorkStore(path), /Invalid work store/);
    });
  }
});

test('L7 a valid saved record with extra keys keeps loading', async (t) => {
  const path = await storePath(t);
  const item = applyGate(building(), { passed: true, proof: PROOF }, T3);
  const scopeReview = { ...RECORD, prompt: 'Independently review the scope.' };
  writeFileSync(path, JSON.stringify({ version: 1, updatedAt: T3, nextSeq: 2, items: [{ ...item, gate: { ...PROOF, scopeReview } }] }));
  const [loaded] = (await loadWorkStore(path)).items;
  assert.ok(loaded !== undefined && 'gate' in loaded && loaded.gate !== undefined);
  assert.deepEqual(gateScopeReview(loaded.gate), scopeReview);
});
