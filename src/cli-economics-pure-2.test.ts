import assert from 'node:assert/strict';

import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';

import { basename, dirname, join } from 'node:path';

import test from 'node:test';

import { resolveRepoStateDir } from './core/cache.js';

import { git, giveTargetsModels, samples, setupPureRepo } from './cli-economics.test.fixture.js';

test('select-agent --economics uses samples only when opted in without an explicit target', async (t) => {
  const { repo, succeed } = setupPureRepo(t);
  writeFileSync(join(repo, 'samples.json'), JSON.stringify(samples.map((sample) => ({ ...sample, passed: true }))));

  const [assignment] = JSON.parse(await succeed('select-agent', '--economics', '--samples', 'samples.json', '--json'));
  assert.equal(assignment.target.id, 'cheap');
  assert.equal(assignment.economicsRecommendation.reason, 'lowest-cost-qualified');
  assert.match(await succeed('select-agent', '--economics', '--samples', 'samples.json'), /Economics: cheap \(lowest-cost-qualified\)/);
  assert.equal(JSON.parse(await succeed('select-agent', '--samples', 'samples.json', '--json'))[0].target.id, 'strong');
  const [explicit] = JSON.parse(await succeed('select-agent', '--economics', '--samples', 'samples.json', '--target', 'strong', '--json'));
  assert.equal(explicit.target.id, 'strong');
});

test('job-run finish records the builder target once', async (t) => {
  const { succeed, stored } = setupPureRepo(t);
  const run = JSON.parse(await succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));
  const finish = () => succeed('job-run', 'finish', run.runId, run.jobs[0].jobId, '--verdict', 'changes-needed', '--summary', 'Not done');

  await finish();
  await finish();

  assert.deepEqual(stored().map(({ runId, attempt, passed, targetId }) => [runId, attempt, passed, targetId]),
    [[run.runId, 1, false, 'cheap']]);
});

test('job-run finish rejects a dangling economics store symlink into the worktree', async (t) => {
  const { repo, env, run, succeed } = setupPureRepo(t);
  const prepared = JSON.parse(await succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const repoId = basename(dirname(resolveRepoStateDir(commonDir, env)));
  const directory = join(env.SVEGA_CACHE_DIR ?? '', 'economics');
  mkdirSync(directory, { recursive: true });
  const target = join(repo, 'leaked.jsonl');
  symlinkSync(target, join(directory, `${repoId}.jsonl`));

  const result = await run('job-run', 'finish', prepared.runId, prepared.jobs[0].jobId, '--verdict', 'changes-needed', '--summary', 'Not done');

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Economics store path .* must be a regular file\./);
  assert.equal(existsSync(target), false);
});

test('job-run finish records the builder target model, not the verifier model', async (t) => {
  const { repo, succeed, stored } = setupPureRepo(t);
  giveTargetsModels(repo);
  const run = JSON.parse(await succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));

  await succeed('job-run', 'finish', run.runId, run.jobs[0].jobId, '--verdict', 'changes-needed', '--summary', 'Not done');

  assert.deepEqual(stored().map(({ targetId, model }) => [targetId, model]), [['cheap', 'vendor-small']]);
});

test('headless job-run keeps each attempt and its own target model across a retry escalation', async (t) => {
  const { repo, run, stored } = setupPureRepo(t, {
    commandExecutor: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
  });
  giveTargetsModels(repo, { afterFailures: 1, target: 'strong' });

  const result = await run('job-run', 'run', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong',
    '--allow-same-verifier', '--max-fix-rounds', '1');

  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(stored().map(({ attempt, passed, targetId, model }) => [attempt, passed, targetId, model]),
    [[1, false, 'cheap', 'vendor-small'], [2, false, 'strong', 'vendor-large']]);
});
