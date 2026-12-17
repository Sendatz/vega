import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { appendModelRunSample, readModelRunSamples, recordMeasuredCost } from './economics-store.js';
import { latestPerRun, type ModelRunSample } from './routing-economics.js';

const missing: ModelRunSample = {
  runId: 'run-1',
  targetId: 'target-a',
  passed: false,
  timestamp: '2026-01-01T00:00:00.000Z',
  jobId: 'job-1',
  attempt: 1,
};
const named: ModelRunSample = { ...missing, model: 'vendor-large' };
const paired: ModelRunSample = { ...named, harness: 'codex' };
const otherHarness: ModelRunSample = { ...named, harness: 'claude' };
const otherModel: ModelRunSample = { ...missing, model: 'vendor-small', harness: 'codex' };
const measured = { runId: 'run-1', jobId: 'job-1', attempt: 1, costUsd: 0.5 };

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length < 2) return [[...items]];
  return items.flatMap((item, index) =>
    permutations(items.filter((_, other) => other !== index)).map((rest) => [item, ...rest]));
}

async function storeWith(context: TestContext, ...samples: readonly ModelRunSample[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'svega-identity-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'samples.jsonl');
  for (const sample of samples) await appendModelRunSample(path, sample);
  return path;
}

test('a paired identity round-trips and model-only samples are not narrowed', async (context) => {
  const alias: ModelRunSample = { ...missing, model: 'opus' };
  const path = await storeWith(context, paired, alias, missing);

  assert.deepStrictEqual(await readModelRunSamples(path), [paired, alias, missing]);
});

test('an invalid pair is never written and its stored row is skipped', async (context) => {
  const invalid = [
    Object.assign({}, named, { harness: 'unknown-tool' }),
    Object.assign({}, named, { harness: 7 }),
    Object.assign({}, missing, { harness: 'codex' }),
    Object.assign({}, paired, { model: ' ' }),
    Object.assign({}, paired, { model: 'opus' }),
    Object.assign({}, paired, { model: 'vendor-latest' }),
  ];
  const path = await storeWith(context, paired);
  const before = await readFile(path, 'utf8');

  for (const sample of invalid) await assert.rejects(appendModelRunSample(path, sample), /Invalid model run sample/);
  assert.equal(await readFile(path, 'utf8'), before);

  await appendFile(path, invalid.map((sample) => `${JSON.stringify(sample)}\n`).join(''), 'utf8');
  assert.deepStrictEqual(await readModelRunSamples(path), [paired]);
});

test('tied rows keep one agreed pair across incomplete rows in any order', () => {
  for (const rows of permutations([paired, named, missing])) {
    assert.deepStrictEqual(latestPerRun(rows), [paired]);
  }
});

test('tied conflicting models drop both halves and conflicting harnesses drop the harness', () => {
  for (const rows of permutations([paired, otherModel, missing])) {
    assert.deepStrictEqual(latestPerRun(rows), [missing]);
  }
  for (const rows of permutations([paired, otherHarness, missing])) {
    assert.deepStrictEqual(latestPerRun(rows), [named]);
  }
});

test('untied rows and distinct attempts keep their own identity', () => {
  const later = { ...named, timestamp: '2026-01-02T00:00:00.000Z' };
  for (const rows of permutations([paired, later])) assert.deepStrictEqual(latestPerRun(rows), [later]);

  const second: ModelRunSample = { ...otherModel, harness: 'claude', attempt: 2 };
  for (const rows of permutations([paired, second])) assert.deepStrictEqual(latestPerRun(rows), [paired, second]);
});

test('a measured cost keeps the agreed pair and replays unchanged', async (context) => {
  const later = { ...missing, timestamp: '2026-01-02T00:00:00.000Z' };
  for (const costUsd of [0, 0.5]) {
    for (const rows of [...permutations([paired, named, missing]), ...permutations([paired, later])]) {
      const path = await storeWith(context, ...rows);

      assert.equal(await recordMeasuredCost(path, { ...measured, costUsd }), 'recorded');
      const recorded = await readFile(path, 'utf8');
      assert.equal(await recordMeasuredCost(path, { ...measured, costUsd }), 'unchanged');

      assert.equal(await readFile(path, 'utf8'), recorded);
      const appended = (await readModelRunSamples(path)).at(-1);
      assert.deepStrictEqual([appended?.model, appended?.harness, appended?.costUsd], ['vendor-large', 'codex', costUsd]);
    }
  }
});

test('a measured cost writes nothing when the attempt has conflicting identities', async (context) => {
  const later = { timestamp: '2026-01-02T00:00:00.000Z' };
  const conflicts = [
    [paired, otherHarness],
    [paired, { ...otherHarness, ...later }],
    [paired, otherModel],
    [paired, { ...named, model: 'vendor-small' }],
  ];
  for (const conflict of conflicts) {
    for (const rows of permutations([...conflict, missing])) {
      const path = await storeWith(context, ...rows);
      const before = await readFile(path, 'utf8');

      await assert.rejects(recordMeasuredCost(path, measured), /ambiguous/);

      assert.equal(await readFile(path, 'utf8'), before);
    }
  }
});

test('a measured cost treats each attempt separately and invents no identity', async (context) => {
  const second: ModelRunSample = { ...otherHarness, attempt: 2 };
  const third: ModelRunSample = { ...missing, attempt: 3 };
  const path = await storeWith(context, paired, second, third);

  for (const attempt of [1, 2, 3]) {
    assert.equal(await recordMeasuredCost(path, { ...measured, attempt }), 'recorded');
  }

  assert.deepStrictEqual((await readModelRunSamples(path)).slice(3), [
    { ...paired, costUsd: 0.5 }, { ...second, costUsd: 0.5 }, { ...third, costUsd: 0.5 },
  ]);
});
