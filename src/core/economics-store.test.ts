import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { appendModelRunSample, economicsSamplesPath, readModelRunSamples } from './economics-store.js';
import type { ModelRunSample } from './routing-economics.js';

async function temporaryCacheRoot(context: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'svega-economics-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const full: ModelRunSample = {
  runId: 'run-1',
  targetId: 'target-a',
  passed: true,
  timestamp: '2026-01-01T00:00:00.000Z',
  costUsd: 0.25,
  escalatedFromTargetId: 'target-b',
  jobId: 'job-1',
  attempt: 2,
};

const minimal: ModelRunSample = {
  runId: 'run-2',
  targetId: 'target-b',
  passed: false,
  timestamp: '2026-01-02T00:00:00.000Z',
};

test('appended samples round-trip without inventing optional fields', async (context) => {
  const path = economicsSamplesPath(await temporaryCacheRoot(context), 'repo-1');

  await appendModelRunSample(path, full);
  await appendModelRunSample(path, minimal);

  assert.deepStrictEqual(await readModelRunSamples(path), [full, minimal]);
});

test('a sample keeps its actual model apart from its routing target', async (context) => {
  const path = economicsSamplesPath(await temporaryCacheRoot(context), 'repo-1');
  const modelled: ModelRunSample = { ...minimal, model: 'vendor-large' };

  await appendModelRunSample(path, modelled);
  await appendModelRunSample(path, minimal);

  assert.deepStrictEqual(await readModelRunSamples(path), [modelled, minimal]);
});

test('a missing file reads as no samples', async (context) => {
  const path = economicsSamplesPath(await temporaryCacheRoot(context));

  assert.deepStrictEqual(await readModelRunSamples(path), []);
});

test('corrupted and invalid lines are skipped while surrounding samples survive', async (context) => {
  const path = economicsSamplesPath(await temporaryCacheRoot(context));

  await appendModelRunSample(path, full);
  await appendFile(path, '{"runId":"trunc\n\nnull\n{"runId":"run-3"}\n', 'utf8');
  await appendModelRunSample(path, minimal);

  assert.deepStrictEqual(await readModelRunSamples(path), [full, minimal]);
});

test('invalid samples are rejected before anything is written', async (context) => {
  const path = economicsSamplesPath(await temporaryCacheRoot(context));

  for (const invalid of [{ runId: ' ' }, { costUsd: -1 }, { costUsd: Number.NaN }, { attempt: 1.5 }]) {
    await assert.rejects(appendModelRunSample(path, { ...full, ...invalid }), /Invalid model run sample/);
  }

  assert.deepStrictEqual(await readModelRunSamples(path), []);
});

test('mutating the sample while an append is pending does not change what is persisted', async (context) => {
  const path = economicsSamplesPath(await temporaryCacheRoot(context));
  const sample = { ...full, costUsd: 0.25 };

  const pending = appendModelRunSample(path, sample);
  sample.costUsd = -1;
  await pending;

  assert.deepStrictEqual(await readModelRunSamples(path), [full]);
});

test('economicsSamplesPath defaults to the global file and rejects path traversal', () => {
  assert.equal(economicsSamplesPath('cache'), join('cache', 'economics', 'global.jsonl'));
  for (const repoId of ['../evil', 'a/b', '', '.hidden', 'a'.repeat(65)]) {
    assert.throws(() => economicsSamplesPath('cache', repoId), /Invalid repository ID/);
  }
});
