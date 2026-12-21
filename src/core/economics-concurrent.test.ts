import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { appendModelRunSample, readModelRunSamples } from './economics-store.js';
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

function runChild(args: readonly string[]): Promise<{ readonly code: number | null; readonly output: string; readonly signal: string | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', args[0] ?? '', ...args.slice(1)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, output, signal }));
  });
}

const childWriter = `
  const [{ recordMeasuredCost }] = await Promise.all([import(process.argv[1])]);
  await recordMeasuredCost(process.argv[2], {
    runId: 'shared-run', jobId: 'shared-job', attempt: 1, costUsd: Number(process.argv[3]),
  });
`;

test('same-value measured costs from separate processes record one charge', async (context) => {
  const directory = await temporaryDirectory(context);
  const file = join(directory, 'samples.jsonl');
  await appendModelRunSample(file, sample('shared-run', 'shared-job', 1));
  const moduleUrl = new URL('./economics-store.js', import.meta.url).href;

  const outcomes = await Promise.all(Array.from({ length: 4 }, () => runChild([childWriter, moduleUrl, file, '0'])));

  assert.deepStrictEqual(outcomes.map(({ code }) => code), [0, 0, 0, 0]);
  assert.deepStrictEqual((await readModelRunSamples(file)).map(({ costUsd }) => costUsd), [undefined, 0]);
});

test('different concurrent measured costs commit only one value and preserve bytes after conflicts', async (context) => {
  const directory = await temporaryDirectory(context);
  const file = join(directory, 'samples.jsonl');
  await appendModelRunSample(file, sample('shared-run', 'shared-job', 1));
  const moduleUrl = new URL('./economics-store.js', import.meta.url).href;

  const outcomes = await Promise.all([0.01, 0.02, 0.03, 0.04].map((cost) =>
    runChild([childWriter, moduleUrl, file, String(cost)])));
  const content = await readFile(file, 'utf8');
  const costs = (await readModelRunSamples(file)).map(({ costUsd }) => costUsd);

  assert.equal(outcomes.filter(({ code }) => code === 0).length, 1);
  assert.equal(outcomes.filter(({ code }) => code !== 0).length, 3);
  for (const outcome of outcomes.filter(({ code }) => code !== 0)) {
    assert.equal(outcome.code, 1);
    assert.equal(outcome.signal, null);
    assert.match(outcome.output, /Error: Run shared-run job shared-job attempt 1 already has a different cost/);
  }
  assert.equal(content.trim().split('\n').length, 2);
  assert.equal(costs[1] !== undefined && [0.01, 0.02, 0.03, 0.04].includes(costs[1]), true);
});
