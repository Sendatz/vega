import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyGate, createWork, loadWorkStore, updateWorkStore } from './work.js';
import type { GateRuntimeReceipt, ReproProof, WorkBinding, WorkItem } from '../types.js';
import type { GateOutcome } from './work.js';

const now = '2026-01-01T00:00:00.000Z';
const baseSha = '1'.repeat(40);
const headSha = '2'.repeat(40);
const policyHash = '3'.repeat(64);
const binding: WorkBinding = { ownership: 'vega', worktreeRoot: '/tmp/work', branch: 'branch', baseRef: 'main', baseSha };
const receipt: GateRuntimeReceipt = {
  schemaVersion: 1,
  baseSha,
  headSha,
  policyHash,
  checkPolicyHash: '4'.repeat(64),
  cli: { status: 'matches', entry: 'bin/svega', buildId: '9'.repeat(64), modulesSha256: '5'.repeat(64) },
  bundledSkills: null,
};

function inProgress(): Extract<WorkItem, { stage: 'in-progress'; kind: 'bug' }> {
  const created = createWork({ title: 'receipt', kind: 'bug', ownerId: 'owner', binding }, 'task-1', now);
  const repro: ReproProof = { command: ['test'], exitCode: 1, stdoutDigest: '6'.repeat(64), stderrDigest: '7'.repeat(64), baseSha, expectation: 'fail', isolated: true, durationMs: 1, ranAt: now };
  return { ...created, stage: 'in-progress', kind: 'bug', repro };
}

function pass(runtime?: GateRuntimeReceipt): WorkItem {
  return applyGate(inProgress(), {
    passed: true,
    proof: {
      headSha, treeSha: '6'.repeat(40), baseSha, policyHash, summary: 'pass', checks: [], ranAt: now,
      ...(runtime === undefined ? {} : { runtime }),
    },
  }, now);
}

test('attaches receipt to successful gate proof and its event while preserving legacy shape', () => {
  const withReceipt = pass(receipt);
  assert.deepEqual(withReceipt.stage === 'checks-passed' ? withReceipt.gate.runtime : undefined, receipt);
  assert.deepEqual(withReceipt.history.at(-1)?.runtime, receipt);
  const legacy = pass();
  assert.equal(legacy.history.at(-1)?.runtime, undefined);
  assert.equal(legacy.stage === 'checks-passed' && Object.hasOwn(legacy.gate, 'runtime'), false);
});

test('checks receipts on gate inputs without binding their base to the task base', () => {
  const advancedBaseSha = '8'.repeat(40);
  const advancedReceipt = { ...receipt, baseSha: advancedBaseSha };
  const accepted = applyGate(inProgress(), {
    passed: true,
    proof: { headSha, treeSha: '6'.repeat(40), baseSha: advancedBaseSha, policyHash, summary: 'pass', checks: [], ranAt: now, runtime: advancedReceipt },
  }, now);
  assert.equal(accepted.stage === 'checks-passed' ? accepted.gate.runtime?.baseSha : undefined, advancedBaseSha);

  const invalid = { passed: true, proof: { headSha, treeSha: '6'.repeat(40), baseSha, policyHash, summary: 'pass', checks: [], ranAt: now, runtime: null } } as unknown as GateOutcome;
  assert.throws(() => applyGate(inProgress(), invalid, now), /runtime receipt/);

  const inheritedProof = Object.assign(Object.create({ runtime: receipt }), {
    headSha, treeSha: '6'.repeat(40), baseSha, policyHash, summary: 'pass', checks: [], ranAt: now,
  });
  const inherited = { passed: true, proof: inheritedProof } as unknown as GateOutcome;
  assert.throws(() => applyGate(inProgress(), inherited, now), /own field/);
});

test('retains each attempt receipt and round trips through public store functions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'svega-runtime-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'work.json');
  const failed = applyGate(inProgress(), { passed: false, failure: { headSha, failing: ['test'], ranAt: now, runtime: receipt } }, now);
  const passed = applyGate(failed, { passed: true, proof: {
    headSha, treeSha: '6'.repeat(40), baseSha, policyHash, summary: 'pass', checks: [], ranAt: now,
    runtime: { ...receipt, cli: { status: 'missing' } },
  } }, now);
  await updateWorkStore(path, (store) => ({ store: { ...store, items: [passed] }, result: undefined }));
  const before = readFileSync(path, 'utf8');
  const loaded = await loadWorkStore(path);
  assert.deepEqual(loaded.items[0], passed);
  assert.equal(readFileSync(path, 'utf8'), before);
  const item = loaded.items[0];
  assert.ok(item);
  assert.deepEqual(item.history.filter((event) => event.cause === 'gate').map((event) => event.runtime), [receipt, { ...receipt, cli: { status: 'missing' } }]);

  const legacy = pass();
  await updateWorkStore(path, (store) => ({ store: { ...store, items: [legacy] }, result: undefined }));
  const legacyBefore = readFileSync(path, 'utf8');
  const legacyLoaded = await loadWorkStore(path);
  assert.deepEqual(legacyLoaded.items[0], legacy);
  assert.equal(readFileSync(path, 'utf8'), legacyBefore);
  assert.equal(legacyLoaded.items[0]?.history.at(-1)?.runtime, undefined);
  assert.equal(legacyLoaded.items[0]?.stage === 'checks-passed' && Object.hasOwn(legacyLoaded.items[0].gate, 'runtime'), false);
});

test('rejects malformed and cross-field receipts in proof, failure, and history', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'svega-runtime-invalid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'work.json');
  const valid = pass(receipt);
  assert.equal(valid.stage, 'checks-passed');
  if (valid.stage !== 'checks-passed') throw new Error('Expected successful gate');
  const cases: readonly unknown[] = [
    { ...valid, gate: { ...valid.gate, runtime: null } },
    { ...valid, gate: { ...valid.gate, runtime: { ...receipt, headSha: '7'.repeat(40) } } },
    { ...valid, gate: { ...valid.gate, runtime: { ...receipt, policyHash: '8'.repeat(64) } } },
    { ...valid, gate: { ...valid.gate, runtime: { ...receipt, cli: { ...receipt.cli, buildId: 'v0.4.1' } } } },
    { ...valid, history: valid.history.map((event, index) => index === valid.history.length - 1 ? { ...event, runtime: null } : event) },
    { ...valid, history: valid.history.map((event, index) => index === valid.history.length - 1 ? { ...event, cause: 'add', runtime: receipt } : event) },
    { ...valid, history: valid.history.map((event, index) => index === valid.history.length - 1 ? { ...event, runtime: { ...receipt, cli: { ...receipt.cli, buildId: 'v0.4.1' } } } : event) },
  ];
  for (const item of cases) {
    writeFileSync(path, JSON.stringify({ version: 1, updatedAt: now, nextSeq: 2, items: [item] }));
    await assert.rejects(() => loadWorkStore(path), /Invalid work store:/);
  }
  const failed = applyGate(inProgress(), { passed: false, failure: { headSha, failing: [], ranAt: now, runtime: receipt } }, now);
  if (failed.stage !== 'in-progress') throw new Error('Expected failed gate');
  writeFileSync(path, JSON.stringify({ version: 1, updatedAt: now, nextSeq: 2, items: [{ ...failed, lastGate: { ...failed.lastGate, runtime: { ...receipt, headSha: '7'.repeat(40) } } }] }));
  await assert.rejects(() => loadWorkStore(path), /Invalid work store:/);
});
