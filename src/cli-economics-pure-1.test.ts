import assert from 'node:assert/strict';

import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { samples, setup, setupPureRepo } from './cli-economics.test.fixture.js';

test('agents economics summarizes run samples per target', async (t) => {
  const { economics, write } = setup(t);
  write(JSON.stringify(samples));

  const result = await economics('--samples', 'samples.json', '--json');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(Object.hasOwn(output, 'recommendation'), false);
  const [summary] = output.economics;
  assert.equal(summary.totalRuns, 4);
  assert.equal(summary.passedRuns, 3);
  assert.equal(summary.passRate, 0.75);
  assert.equal(summary.averageCostUsd, 0.5);

  assert.match((await economics('--samples', 'samples.json')).stdout, /cheap\t4\t3\t75\.0%\t0\.5000\t0/);
});

test('agents economics --recommend includes a target recommendation', async (t) => {
  const { economics, write } = setup(t);
  write(JSON.stringify(samples));

  const result = await economics('--samples', 'samples.json', '--recommend', '--json');
  assert.equal(result.status, 0, result.stderr);
  const { recommendation } = JSON.parse(result.stdout);
  assert.equal(recommendation.target.id, 'cheap');
  assert.equal(recommendation.reason, 'fallback-none-qualified');
});

test('agents economics exits 1 with a clear error on bad input', async (t) => {
  const { economics, write } = setup(t);
  const fails = async (message: RegExp, ...args: string[]) => {
    const result = await economics(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  };

  await fails(/not a git repository/i);
  write('{not json');
  await fails(/--samples is not valid JSON/, '--samples', 'samples.json');
  write('{}');
  await fails(/--samples must contain a JSON array/, '--samples', 'samples.json');
  for (const invalid of [null, { ...samples[0], passed: 'yes' }, { ...samples[0], costUsd: -1 }, { ...samples[0], escalatedFromTargetId: 1 }, { ...samples[0], model: 1 }]) {
    write(JSON.stringify([samples[0], invalid]));
    await fails(/--samples entry 1 is malformed/, '--samples', 'samples.json');
  }
});

test('agents economics reads an empty repository store and select-agent --economics keeps explicit routing', async (t) => {
  const { succeed } = setupPureRepo(t);

  assert.deepEqual(JSON.parse(await succeed('agents', 'economics', '--json')), { economics: [] });
  const baseline = await succeed('select-agent', '--json');
  assert.equal(await succeed('select-agent', '--economics', '--json'), baseline);
  assert.equal(JSON.parse(baseline)[0].target.id, 'strong');
});

test('select-agent --economics preserves configured routing when no sample matches a configured target', async (t) => {
  const { repo, succeed } = setupPureRepo(t);
  writeFileSync(join(repo, 'samples.json'), JSON.stringify(samples.map((sample) => ({ ...sample, targetId: 'implementer' }))));

  assert.equal(await succeed('select-agent', '--economics', '--samples', 'samples.json', '--json'), await succeed('select-agent', '--json'));
  assert.equal(await succeed('select-agent', '--economics', '--samples', 'samples.json'), await succeed('select-agent'));
});

test('headless job-run records every round', async (t) => {
  const { run, stored } = setupPureRepo(t, {
    commandExecutor: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
  });

  const result = await run('job-run', 'run', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--max-fix-rounds', '1');

  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(stored().map(({ attempt, passed, targetId }) => [attempt, passed, targetId]),
    [[1, false, 'cheap'], [2, false, 'cheap']]);
});

test('headless job-run records attempts when finalization fails', async (t) => {
  let cacheDir = '';
  const { env, run, stored } = setupPureRepo(t, {
    commandExecutor: async () => {
      const runsDir = join(cacheDir, 'runs');
      for (const entry of readdirSync(runsDir)) {
        if (entry.endsWith('.json')) {
          mkdirSync(join(runsDir, entry.slice(0, -'.json'.length), 'job-1', 'finalization.json'), { recursive: true });
        }
      }
      return { exitCode: 1, stdout: '', stderr: '' };
    },
  });
  cacheDir = env.SVEGA_CACHE_DIR ?? '';

  const result = await run('job-run', 'run', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--max-fix-rounds', '0', '--json');

  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).jobs[0].finalized, false);
  assert.deepEqual(stored().map(({ attempt, passed, targetId }) => [attempt, passed, targetId]), [[1, false, 'cheap']]);
});
