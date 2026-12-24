import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import {
  hostStartCount, invokeTask, parseSuccess, readHostEntries, seedCompletedDispatchRecovery, type DispatchRead,
} from './cli-dispatch-recovery.test.fixture.js';
import { installFakeGh } from './cli-landing-install.test.fixture.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import type { WorkItem } from './types.js';

test('recovered dispatch task merges once manually and preserves completed dispatch and sibling state', async (t) => {
  const {
    fx, repo, firstItem: readyTask, secondItem: waitingTask, readyHead, waitingHead,
    hostLog, ownerB, requestId, receipt, expiresAt,
  } = await seedCompletedDispatchRecovery(t);

  const storedTask = async (taskId: string) => {
    const currentStore = await loadWorkStore(defaultWorkStorePath(fx.stateDir()));
    const current = currentStore.items.find(({ id }) => id === taskId);
    assert.ok(current);
    return current;
  };
  const readyRoot = readyTask.binding.worktreeRoot;
  const waitingRoot = waitingTask.binding.worktreeRoot;
  const waitingBeforeImplementation = await storedTask(waitingTask.id);

  const reproProbe = `PATH=/usr/bin:/bin
if grep -Eq '^v[12]$' app.txt; then
  printf "TAP version 13\\n# Subtest: app marker behavior\\nok 1 - app marker behavior\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 0
else
  printf "TAP version 13\\n# Subtest: app marker behavior\\nnot ok 1 - app marker behavior\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 1
fi`;
  parseSuccess(await fx.run([
    'task', 'reproduce', readyTask.id, '--accept-passing-base', '--json', '--', '/bin/sh', '-c', reproProbe,
  ]));
  writeFileSync(join(readyRoot, 'app.txt'), 'v2\n');
  if (tryCommitAllLooseSync(readyRoot, { message: 'implement recovery change' }) === undefined) {
    fx.git(readyRoot, 'add', 'app.txt');
    fx.git(readyRoot, 'commit', '-m', 'implement recovery change');
  }
  const implementedHead = fx.git(readyRoot, 'rev-parse', 'HEAD');
  parseSuccess(await fx.run(['task', 'run-checks', readyTask.id, '--json']));
  parseSuccess(await fx.run([
    'task', 'record-review', readyTask.id, '--pass', '--by', 'reviewer-c',
    '--evidence', `observed app.txt v2 at ${implementedHead}`, '--json',
  ]));

  const trunkSha = fx.git(fx.repo, 'rev-parse', 'main');
  const expectedMergeSha = '9'.repeat(40);
  const fakeGhBin = join(fx.root, 'fake-gh-bin');
  const ghLog = join(fx.root, 'fake-gh.log');
  installFakeGh(fakeGhBin, ghLog, implementedHead, trunkSha, 41);
  const ghEnv = { ...fx.env, PATH: `${fakeGhBin}${delimiter}${fx.env.PATH ?? ''}` };
  const ghMergeWrites = () => (existsSync(ghLog) ? readFileSync(ghLog, 'utf8').trim().split('\n') : []).filter((call) => call === 'pr merge');

  const merged = await fx.run(['task', 'merge', readyTask.id, '--json'], { env: ghEnv });
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  const mergedOutput = JSON.parse(merged.stdout) as { readonly item: WorkItem; readonly result: { readonly status: string } };
  assert.equal(mergedOutput.result.status, 'merged');
  if (mergedOutput.item.stage !== 'merged') assert.fail(`expected merged output item, got ${mergedOutput.item.stage}`);
  assert.equal(mergedOutput.item.landing.prNumber, 41);
  assert.equal(mergedOutput.item.landing.mergeCommitSha, expectedMergeSha);
  const mergedItem = await storedTask(readyTask.id);
  if (mergedItem.stage !== 'merged') assert.fail(`expected persisted merged item, got ${mergedItem.stage}`);
  assert.equal(mergedItem.pr, 41);
  assert.equal(mergedItem.landing.mergeCommitSha, expectedMergeSha);
  assert.deepEqual(ghMergeWrites(), ['pr merge']);

  const retry = await fx.run(['task', 'merge', readyTask.id, '--json'], { env: ghEnv });
  assert.equal(retry.code, 1, `${retry.stdout}\n${retry.stderr}`);
  assert.match(`${retry.stdout}\n${retry.stderr}`, /in stage merged/);
  assert.deepEqual(ghMergeWrites(), ['pr merge']);

  const finalRead = parseSuccess<DispatchRead>(await invokeTask(fx, ['task', 'dispatch', '--json']));
  assert.equal(finalRead.repo, repo);
  const finalDispatch = finalRead.state;
  assert.ok(finalDispatch);
  assert.equal(finalDispatch.owner, ownerB);
  assert.equal(finalDispatch.generation, 2);
  assert.equal(finalDispatch.requests.length, 1);
  const completedRequest = finalDispatch.requests.find((request) => request.requestId === requestId);
  assert.ok(completedRequest);
  assert.deepEqual(completedRequest, {
    requestId,
    taskId: readyTask.id,
    stage: 'implement',
    observedHead: readyHead,
    expiresAt,
    status: 'completed',
    receipt,
  });

  assert.deepEqual(await storedTask(waitingTask.id), waitingBeforeImplementation);
  assert.equal(fx.git(waitingRoot, 'rev-parse', 'HEAD'), waitingHead);
  assert.equal(fx.git(waitingRoot, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.equal(readFileSync(join(waitingRoot, 'app.txt'), 'utf8'), 'v1\n');
  assert.equal(readFileSync(join(fx.repo, 'app.txt'), 'utf8'), 'v1\n');
  assert.equal(fx.git(fx.repo, 'rev-parse', 'main'), trunkSha);
  assert.deepEqual(readHostEntries(hostLog).map((entry) => entry.action), ['start', 'receipt']);
  assert.equal(hostStartCount(hostLog), 1);
});
