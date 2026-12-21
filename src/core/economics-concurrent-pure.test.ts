import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { appendModelRunSample, readModelRunSamples, recordMeasuredCost } from './economics-store.js';
import { acquireLock, releaseLock } from './lock.js';
import type { ModelRunSample } from './routing-economics.js';

async function temporaryDirectory(context: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'svega-economics-concurrent-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function sample(runId: string, jobId: string, attempt: number): ModelRunSample {
  return {
    runId,
    jobId,
    attempt,
    targetId: 'target-a',
    model: 'model-a',
    passed: true,
    timestamp: '2026-12-15T00:00:00.000Z',
  };
}

test('different attempt keys and separate files keep independent measured costs', async (context) => {
  const directory = await temporaryDirectory(context);
  const firstFile = join(directory, 'first.jsonl');
  const secondFile = join(directory, 'second.jsonl');
  await appendModelRunSample(firstFile, sample('run-a', 'job-a', 1));
  await appendModelRunSample(firstFile, sample('run-a', 'job-a', 2));
  await appendModelRunSample(secondFile, sample('run-b', 'job-b', 1));

  const results = await Promise.all([
    recordMeasuredCost(firstFile, { runId: 'run-a', jobId: 'job-a', attempt: 1, costUsd: 0.1 }),
    recordMeasuredCost(firstFile, { runId: 'run-a', jobId: 'job-a', attempt: 2, costUsd: 0.2 }),
    recordMeasuredCost(secondFile, { runId: 'run-b', jobId: 'job-b', attempt: 1, costUsd: 0.3 }),
  ]);

  assert.deepStrictEqual(results, ['recorded', 'recorded', 'recorded']);
  assert.deepStrictEqual(
    (await readModelRunSamples(firstFile)).slice(2).map(({ costUsd }) => costUsd).sort(),
    [0.1, 0.2],
  );
  assert.equal((await readModelRunSamples(secondFile)).at(-1)?.costUsd, 0.3);
});

test('a failed measured cost releases the file lock without changing bytes', async (context) => {
  const directory = await temporaryDirectory(context);
  const file = join(directory, 'samples.jsonl');
  await appendModelRunSample(file, sample('run-a', 'job-a', 1));
  const before = await readFile(file, 'utf8');

  await assert.rejects(recordMeasuredCost(file, { runId: 'missing', jobId: 'job-a', attempt: 1, costUsd: 0.1 }), /No economics sample/);
  const lock = await acquireLock(dirname(file), 'samples.jsonl');
  await releaseLock(lock);

  assert.equal(await readFile(file, 'utf8'), before);
});

test('public sample appends serialize with measured costs and preserve newline-less storage', async (context) => {
  const directory = await temporaryDirectory(context);
  const file = join(directory, 'samples.jsonl');
  const initial = JSON.stringify(sample('run-a', 'job-a', 1));
  await writeFile(file, initial, 'utf8');

  const results = await Promise.all([
    recordMeasuredCost(file, { runId: 'run-a', jobId: 'job-a', attempt: 1, costUsd: 0.5 }),
    appendModelRunSample(file, sample('run-b', 'job-b', 1)),
  ]);
  const content = await readFile(file, 'utf8');
  const rows = await readModelRunSamples(file);

  assert.equal(results[0], 'recorded');
  assert.equal(content.startsWith(`${initial}\n`), true);
  assert.equal(rows.length, 3);
  assert.deepStrictEqual(rows.map(({ runId }) => runId).sort(), ['run-a', 'run-a', 'run-b']);
  assert.equal(rows.filter(({ costUsd }) => costUsd === 0.5).length, 1);
  const lock = await acquireLock(dirname(file), 'samples.jsonl');
  await releaseLock(lock);
});
