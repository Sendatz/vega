import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyRepro, createWork, loadWorkStore, updateWorkStore } from './work.js';
import type { ReproRun } from './work.js';
import type { WorkBinding, WorkItem, WorkStore } from '../types.js';

const NOW = '2026-01-01T00:00:00.000Z';
const SHA = 'a'.repeat(40);
const BINDING: WorkBinding = {
  ownership: 'vega',
  worktreeRoot: '/tmp/repro-root',
  branch: 'svega/repro-root',
  baseRef: 'refs/heads/main',
  baseSha: SHA,
};
const RUN: ReproRun = {
  command: ['node', '-e', 'process.exit(1)'],
  exitCode: 1,
  timedOut: false,
  stdoutDigest: 'b'.repeat(64),
  stderrDigest: 'c'.repeat(64),
  baseSha: SHA,
  isolated: true,
  durationMs: 1,
};
const DIGEST = 'd'.repeat(64);

function withStore(run: (storePath: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'svega-repro-root-'));
  return run(join(directory, 'work.json')).finally(() => rmSync(directory, { recursive: true, force: true }));
}

async function recordProof(storePath: string, workspaceDigest?: unknown): Promise<WorkItem> {
  const work = createWork({ title: 'Repro root', kind: 'bug', ownerId: 'owner', binding: BINDING }, 'task-1', NOW);
  const run = workspaceDigest === undefined ? RUN : { ...RUN, workspaceDigest } as ReproRun;
  const result = applyRepro(work, run, false, NOW);
  await updateWorkStore(storePath, (store) => ({ store: { ...store, items: [result] }, result: undefined }));
  return result;
}

test('reproduction workspace digests round trip while legacy proof shape stays unchanged', async () => {
  await withStore(async (storePath) => {
    const first = await recordProof(storePath, DIGEST);
    const second = applyRepro(createWork({ title: 'Second', kind: 'bug', ownerId: 'owner', binding: BINDING }, 'task-2', NOW), { ...RUN, workspaceDigest: 'e'.repeat(64) } as ReproRun, false, NOW);
    await updateWorkStore(storePath, (store) => ({ store: { ...store, items: [first, second] }, result: undefined }));
    const loaded = await loadWorkStore(storePath);
    assert.equal(loaded.items[0]?.stage === 'base-result-recorded' ? loaded.items[0].repro.workspaceDigest : undefined, DIGEST);
    assert.equal(loaded.items[1]?.stage === 'base-result-recorded' ? loaded.items[1].repro.workspaceDigest : undefined, 'e'.repeat(64));

    const legacy = await recordProof(storePath);
    assert.equal(legacy.stage === 'base-result-recorded' && Object.hasOwn(legacy.repro, 'workspaceDigest'), false);
    const serialized = JSON.parse(readFileSync(storePath, 'utf8')) as WorkStore;
    const legacyProof = serialized.items[0];
    assert.equal(legacyProof?.stage === 'base-result-recorded' && Object.hasOwn(legacyProof.repro, 'workspaceDigest'), false);
  });
});

test('invalid workspace digests are rejected before recording and when reloading', async () => {
  const invalid: readonly unknown[] = ['', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), 'A'.repeat(64), '0'.repeat(64), 42, null];
  for (const value of invalid) {
    const run = { ...RUN, workspaceDigest: value } as ReproRun;
    assert.throws(() => applyRepro(createWork({ title: 'Invalid', kind: 'bug', ownerId: 'owner', binding: BINDING }, 'task-1', NOW), run, false, NOW));
    await withStore(async (storePath) => {
      const valid = await recordProof(storePath, DIGEST);
      if (valid.stage !== 'base-result-recorded') throw new Error('expected proof');
      const broken = { ...valid, repro: { ...valid.repro, workspaceDigest: value } };
      writeFileSync(storePath, JSON.stringify({ version: 1, updatedAt: NOW, nextSeq: 2, items: [broken] }));
      await assert.rejects(() => loadWorkStore(storePath), /Invalid work store/);
    });
  }
});
