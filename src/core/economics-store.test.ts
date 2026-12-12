import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { appendModelRunSample, economicsSamplesPath, readModelRunSamples, recordMeasuredCost } from './economics-store.js';
import { summarizeModelEconomics, type ModelRunSample } from './routing-economics.js';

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

const measured = { runId: 'run-2', jobId: 'job-1', attempt: 1, costUsd: 0.5 };
const unpriced: ModelRunSample = { ...minimal, jobId: 'job-1', attempt: 1, model: 'vendor-large' };

async function storeWith(context: TestContext, ...samples: readonly ModelRunSample[]): Promise<string> {
  const path = economicsSamplesPath(await temporaryCacheRoot(context), 'repo-1');
  for (const sample of samples) await appendModelRunSample(path, sample);
  return path;
}

test('recording a cost appends a priced copy of the one known attempt and rewrites nothing', async (context) => {
  const retry = { ...unpriced, attempt: 2 };
  const path = await storeWith(context, unpriced, retry);
  const before = await readFile(path, 'utf8');

  assert.equal(await recordMeasuredCost(path, measured), 'recorded');

  assert.ok((await readFile(path, 'utf8')).startsWith(before));
  assert.deepStrictEqual(await readModelRunSamples(path), [unpriced, retry, { ...unpriced, costUsd: 0.5 }]);
});

test('recording the identical cost again writes nothing', async (context) => {
  const path = await storeWith(context, unpriced);
  await recordMeasuredCost(path, measured);
  const before = await readFile(path, 'utf8');

  assert.equal(await recordMeasuredCost(path, measured), 'unchanged');

  assert.equal(await readFile(path, 'utf8'), before);
});

test('recording a cost for an unknown attempt fails without creating a trial', async (context) => {
  const path = await storeWith(context, unpriced, minimal);
  const before = await readFile(path, 'utf8');

  for (const unknown of [{ runId: 'run-9' }, { jobId: 'job-9' }, { attempt: 2 }]) {
    await assert.rejects(recordMeasuredCost(path, { ...measured, ...unknown }), /No economics sample/);
  }
  await assert.rejects(recordMeasuredCost(`${path}.absent`, measured), /No economics sample/);

  assert.equal(await readFile(path, 'utf8'), before);
  assert.deepStrictEqual(await readModelRunSamples(`${path}.absent`), []);
});

test('recording a different cost for a priced attempt is rejected', async (context) => {
  const path = await storeWith(context, unpriced);
  await recordMeasuredCost(path, measured);
  const before = await readFile(path, 'utf8');

  await assert.rejects(recordMeasuredCost(path, { ...measured, costUsd: 0.75 }), /already has a different cost/);

  assert.equal(await readFile(path, 'utf8'), before);
});

test('recording a cost is rejected when rows for the attempt disagree', async (context) => {
  for (const other of [{ targetId: 'target-c' }, { model: 'vendor-small' }, { passed: true }, { escalatedFromTargetId: 'target-c' }]) {
    const path = await storeWith(context, unpriced, { ...unpriced, ...other });
    const before = await readFile(path, 'utf8');

    await assert.rejects(recordMeasuredCost(path, measured), /ambiguous/);

    assert.equal(await readFile(path, 'utf8'), before);
  }
});

test('a later unpriced duplicate row does not hide a cost that is recorded again', async (context) => {
  const path = await storeWith(context, unpriced);
  await recordMeasuredCost(path, measured);
  await appendModelRunSample(path, { ...unpriced, timestamp: '2026-01-03T00:00:00.000Z' });

  assert.equal(await recordMeasuredCost(path, measured), 'recorded');
  assert.equal(await recordMeasuredCost(path, measured), 'unchanged');

  const [summary] = summarizeModelEconomics(await readModelRunSamples(path));
  assert.deepStrictEqual([summary?.totalRuns, summary?.costSampleCount, summary?.totalCostUsd], [1, 1, 0.5]);
});

test('recording an unusable cost is rejected and writes nothing', async (context) => {
  const path = await storeWith(context, unpriced);
  await recordMeasuredCost(path, measured);
  const before = await readFile(path, 'utf8');

  for (const costUsd of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(recordMeasuredCost(path, { ...measured, costUsd }), /finite nonnegative/);
  }

  assert.equal(await readFile(path, 'utf8'), before);
});

test('recording after a truncated final line keeps both the fragment and the cost', async (context) => {
  const path = await storeWith(context, unpriced);
  await appendFile(path, '{"runId":"trunc', 'utf8');
  const before = await readFile(path, 'utf8');

  await recordMeasuredCost(path, measured);

  assert.ok((await readFile(path, 'utf8')).startsWith(`${before}\n`));
  assert.deepStrictEqual(await readModelRunSamples(path), [unpriced, { ...unpriced, costUsd: 0.5 }]);
});

const unnamedTwin: ModelRunSample = { ...minimal, jobId: 'job-1', attempt: 1 };

test('one known model is priced across twins that omit it, in either order', async (context) => {
  for (const unknown of [unnamedTwin, { ...unnamedTwin, model: ' ' }]) {
    for (const rows of [[unpriced, unknown], [unknown, unpriced]]) {
      const path = await storeWith(context, ...rows);

      assert.equal(await recordMeasuredCost(path, measured), 'recorded');
      const recorded = await readFile(path, 'utf8');
      assert.equal(await recordMeasuredCost(path, measured), 'unchanged');

      assert.equal(await readFile(path, 'utf8'), recorded);
      assert.deepStrictEqual(await readModelRunSamples(path), [...rows, { ...unpriced, costUsd: 0.5 }]);
    }
  }
});

test('priced twins that differ only by a missing model are not charged again', async (context) => {
  const named = { ...unpriced, costUsd: 0.5 };
  const unnamed = { ...unnamedTwin, costUsd: 0.5 };
  for (const rows of [[named, unnamed], [unnamed, named]]) {
    const path = await storeWith(context, ...rows);
    const before = await readFile(path, 'utf8');

    assert.equal(await recordMeasuredCost(path, measured), 'unchanged');

    assert.equal(await readFile(path, 'utf8'), before);
  }
});

test('a later unnamed twin keeps its timestamp and takes the known model', async (context) => {
  const later = { ...unnamedTwin, timestamp: '2026-01-03T00:00:00.000Z' };
  const path = await storeWith(context, unpriced, later);

  assert.equal(await recordMeasuredCost(path, measured), 'recorded');

  assert.deepStrictEqual((await readModelRunSamples(path)).at(-1), { ...later, model: 'vendor-large', costUsd: 0.5 });
});

test('twins with no known model stay unknown and accept a zero cost', async (context) => {
  const path = await storeWith(context, unnamedTwin, unnamedTwin);

  assert.equal(await recordMeasuredCost(path, { ...measured, costUsd: 0 }), 'recorded');
  assert.equal(await recordMeasuredCost(path, { ...measured, costUsd: 0 }), 'unchanged');

  assert.deepStrictEqual((await readModelRunSamples(path)).slice(2), [{ ...unnamedTwin, costUsd: 0 }]);
});

test('an unnamed twin never settles conflicting models, costs or facts', async (context) => {
  const conflicts: readonly (readonly [Partial<ModelRunSample>, RegExp])[] = [
    [{ model: 'vendor-small' }, /ambiguous/],
    [{ targetId: 'target-c' }, /ambiguous/],
    [{ passed: true }, /ambiguous/],
    [{ escalatedFromTargetId: 'target-c' }, /ambiguous/],
    [{ costUsd: 0.75 }, /already has a different cost/],
  ];
  for (const [change, message] of conflicts) {
    for (const rows of [[unpriced, unnamedTwin, { ...unpriced, ...change }], [{ ...unpriced, ...change }, unnamedTwin, unpriced]]) {
      const path = await storeWith(context, ...rows);
      const before = await readFile(path, 'utf8');

      await assert.rejects(recordMeasuredCost(path, measured), message);

      assert.equal(await readFile(path, 'utf8'), before);
    }
  }
});
