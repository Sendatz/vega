import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { WorkItem } from '../types.js';
import { applyRepro, claimActiveRun, clearActiveRun, createWork, loadWorkStore, stopWork } from './work.js';
import type { NewWork, ReproRun } from './work.js';

const NOW = '2026-01-01T00:00:00.000Z';
const INPUT: NewWork = {
  title: 'Task', kind: 'bug', ownerId: 'owner',
  binding: { ownership: 'vega', worktreeRoot: '/work', branch: 'b', baseRef: 'main', baseSha: 'a'.repeat(40) },
};
const RUN: ReproRun = {
  command: ['false'], exitCode: 1, timedOut: false, stdoutDigest: '1'.repeat(64),
  stderrDigest: '2'.repeat(64), baseSha: 'a'.repeat(40), isolated: false, durationMs: 1,
};
const identity = ({ model, harness }: WorkItem) => ({ model, harness });

async function reload(item: object): Promise<WorkItem> {
  const root = mkdtempSync(join(tmpdir(), 'work-model-'));
  try {
    const path = join(root, 'work.json');
    writeFileSync(path, JSON.stringify({ version: 1, updatedAt: NOW, nextSeq: 2, items: [item] }));
    const [loaded] = (await loadWorkStore(path)).items;
    assert.ok(loaded);
    return loaded;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function transitions(item: WorkItem): WorkItem[] {
  const claimed = claimActiveRun(item, 'repro', process.pid, 'token', NOW);
  const reproduced = applyRepro(clearActiveRun(claimed), RUN, false, NOW);
  return [claimed, reproduced, stopWork(reproduced, 'user-requested-stop', 'halt', NOW)];
}

test('new tasks keep harness and exact model apart through transitions and reload', async () => {
  const accepted: Pick<NewWork, 'model' | 'harness'>[] = [
    { harness: 'claude', model: 'claude-sonnet-5-5' },
    { harness: 'codex', model: 'gpt-6-luna' },
    { model: 'gpt-6-luna' },
    {},
  ];
  for (const given of accepted) {
    const created = createWork({ ...INPUT, ...given }, 'task-1', NOW);
    for (const item of [created, ...transitions(created)]) {
      assert.deepEqual(identity(item), { model: given.model, harness: given.harness });
      assert.deepEqual(await reload(item), item);
    }
    assert.equal('model' in created, 'model' in given);
    assert.equal('harness' in created, 'harness' in given);
  }
});

test('new tasks reject an unclear model or harness', () => {
  const rejected = [
    { model: 'sonnet' }, { model: 'codex' }, { model: ' gpt-6-luna ' }, { model: '' },
    { harness: 'claude' }, { harness: '', model: 'gpt-6-luna' }, { harness: 'Claude', model: 'claude-sonnet-5-5' },
    { harness: 'unknown', model: 'gpt-6-luna' }, { harness: 'codex', model: 'codex' },
  ];
  for (const given of rejected) {
    assert.throws(() => createWork({ ...INPUT, ...given }, 'task-1', NOW), Error, JSON.stringify(given));
  }
});

test('an unknown harness denial names --harness without echoing the input', () => {
  const given = { harness: 'madeup', model: 'o3' };
  assert.throws(() => createWork({ ...INPUT, ...given }, 'task-1', NOW), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Unknown agent harness.*--harness/);
    assert.doesNotMatch(error.message, /madeup/);
    return true;
  });
});

test('legacy model-only tasks reload and transition unchanged', async () => {
  for (const model of ['sonnet', 'codex']) {
    const legacy: WorkItem = { ...createWork(INPUT, 'task-1', NOW), model };
    const loaded = await reload(legacy);
    assert.deepEqual(loaded, legacy);
    for (const item of transitions(loaded)) {
      assert.deepEqual(identity(item), { model, harness: undefined });
      assert.equal('harness' in item, false);
    }
  }
});

test('stored harness without a specific model or with an unknown ID is rejected', async () => {
  const base = createWork(INPUT, 'task-1', NOW);
  const invalid = [
    { harness: 'claude' }, { harness: 'claude', model: 'sonnet' },
    { harness: '', model: 'gpt-6-luna' }, { harness: 'other', model: 'gpt-6-luna' }, { harness: 1, model: 'gpt-6-luna' },
  ];
  for (const given of invalid) {
    await assert.rejects(reload({ ...base, ...given }), /Invalid work store/, JSON.stringify(given));
  }
});
