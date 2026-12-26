import assert from 'node:assert/strict';

import { writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { giveTargetsModels, samples, setupPureRepo } from './cli-economics.test.fixture.js';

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
