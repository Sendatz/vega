import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import {
  invokeTask, parseSuccess, seedCompletedDispatchRecovery, type DispatchRead,
} from './cli-dispatch-recovery.test.fixture.js';
import { installFakeGh } from './cli-landing.test.fixture.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import type { WorkItem } from './types.js';

test('recovered dispatch task completes reproduction, checks, review, and holds automatic risk merge', async (t) => {
  const {
    fx, firstItem: readyTask, secondItem: waitingTask, readyHead,
  } = await seedCompletedDispatchRecovery(t);

  const storedTask = async (taskId: string) => {
    const currentStore = await loadWorkStore(defaultWorkStorePath(fx.stateDir()));
    const current = currentStore.items.find(({ id }) => id === taskId);
    assert.ok(current);
    return current;
  };
  const readyRoot = readyTask.binding.worktreeRoot;
  const waitingRoot = waitingTask.binding.worktreeRoot;
  assert.equal(readFileSync(join(readyRoot, 'app.txt'), 'utf8'), 'v1\n');
  assert.equal(readFileSync(join(waitingRoot, 'app.txt'), 'utf8'), 'v1\n');

  const reproScript = `
    const assert = require('node:assert/strict');
    const { readFileSync } = require('node:fs');
    require('node:test')('app marker behavior', () => {
      const text = readFileSync('app.txt', 'utf8');
      const behavior = text === 'v1\\n' ? 'base' : text === 'v2\\n' ? 'implemented' : 'unexpected';
      if (text === 'v1\\n') assert.equal(behavior, 'base');
      if (text === 'v2\\n') assert.equal(behavior, 'implemented');
      assert.notEqual(behavior, 'unexpected');
    });
  `;
  const reproduced = parseSuccess<{ readonly item: WorkItem }>(await fx.run([
    'task', 'reproduce', readyTask.id, '--accept-passing-base', '--json', '--', process.execPath, '-e', reproScript,
  ]));
  assert.equal(reproduced.item.id, readyTask.id);
  if (reproduced.item.stage !== 'created' || reproduced.item.kind !== 'change') {
    assert.fail(`expected passing base on created change task, got ${reproduced.item.stage}`);
  }
  assert.equal(reproduced.item.repro?.expectation, 'pass');
  assert.equal(reproduced.item.repro?.exitCode, 0);
  assert.equal(reproduced.item.repro?.baseSha, readyHead);

  writeFileSync(join(readyRoot, 'app.txt'), 'v2\n');
  assert.equal(readFileSync(join(readyRoot, 'app.txt'), 'utf8'), 'v2\n');
  assert.equal(readFileSync(join(waitingRoot, 'app.txt'), 'utf8'), 'v1\n');
  assert.equal(readFileSync(join(fx.repo, 'app.txt'), 'utf8'), 'v1\n');
  if (tryCommitAllLooseSync(readyRoot, { message: 'implement recovery change' }) === undefined) {
    fx.git(readyRoot, 'add', 'app.txt');
    fx.git(readyRoot, 'commit', '-m', 'implement recovery change');
  }
  const implementedHead = fx.git(readyRoot, 'rev-parse', 'HEAD');
  assert.notEqual(implementedHead, readyHead);
  assert.equal(fx.git(readyRoot, 'status', '--porcelain', '--untracked-files=all'), '');

  const checked = parseSuccess<{ readonly item: WorkItem }>(await fx.run(['task', 'run-checks', readyTask.id, '--json']));
  assert.equal(checked.item.id, readyTask.id);
  if (checked.item.stage !== 'checks-passed') assert.fail(`expected checks-passed, got ${checked.item.stage}`);
  const checkedHead = checked.item.gate.headSha;
  assert.equal(checkedHead, implementedHead);
  assert.match(checked.item.gate.summary, /repro:pass/);
  const checkedItem = await storedTask(readyTask.id);
  if (checkedItem.stage !== 'checks-passed') assert.fail(`expected persisted checks-passed, got ${checkedItem.stage}`);
  assert.equal(checkedItem.gate.headSha, implementedHead);

  const selfReview = await fx.run([
    'task', 'record-review', readyTask.id, '--pass', '--by', readyTask.ownerId,
    '--evidence', 'self-review must not advance the stage', '--json',
  ]);
  assert.equal(selfReview.code, 1);
  assert.equal(selfReview.stdout, '');
  assert.match(selfReview.stderr, /Reviewer must differ from the owner/);
  const afterSelfReview = await storedTask(readyTask.id);
  if (afterSelfReview.stage !== 'checks-passed') assert.fail(`self-review advanced stage to ${afterSelfReview.stage}`);
  assert.equal(afterSelfReview.gate.headSha, implementedHead);

  const reviewer = 'reviewer-c';
  const evidence = `observed app.txt v2 and repro-backed checks passed at ${checkedHead}`;
  const reviewed = parseSuccess<{ readonly item: WorkItem }>(await fx.run([
    'task', 'record-review', readyTask.id, '--pass', '--by', reviewer, '--evidence', evidence, '--json',
  ]));
  if (reviewed.item.stage !== 'review-passed') assert.fail(`expected review-passed, got ${reviewed.item.stage}`);
  assert.equal(reviewed.item.gate.headSha, implementedHead);
  assert.equal(reviewed.item.verdict.verifierId, reviewer);
  assert.equal(reviewed.item.verdict.headSha, implementedHead);
  const reviewedItem = await storedTask(readyTask.id);
  if (reviewedItem.stage !== 'review-passed') assert.fail(`expected persisted review-passed, got ${reviewedItem.stage}`);

  const trunkSha = fx.git(fx.repo, 'rev-parse', 'main');
  const fakeGhBin = join(fx.root, 'fake-gh-bin');
  const ghLog = join(fx.root, 'fake-gh.log');
  installFakeGh(fakeGhBin, ghLog, implementedHead, trunkSha, 41);
  const ghEnv = { ...fx.env, PATH: `${fakeGhBin}${delimiter}${fx.env.PATH ?? ''}` };
  const ghMergeWrites = () => (existsSync(ghLog) ? readFileSync(ghLog, 'utf8').trim().split('\n') : []).filter((call) => call === 'pr merge');

  const gated = await fx.run(['task', 'check-merge', readyTask.id, '--risk-auto', '--json'], { env: ghEnv });
  assert.equal(gated.code, 1, `${gated.stdout}\n${gated.stderr}`);
  const gatedReport = JSON.parse(gated.stdout) as { readonly risk: { readonly tier: string; readonly decision: string } };
  assert.equal(gatedReport.risk.tier, 'medium');
  assert.equal(gatedReport.risk.decision, 'human-review');
  assert.deepEqual(ghMergeWrites(), []);

  const blocked = await fx.run(['task', 'merge', readyTask.id, '--risk-auto', '--json'], { env: ghEnv });
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const blockedReport = JSON.parse(blocked.stdout) as {
    readonly result: { readonly status: string; readonly reason: string };
    readonly risk: { readonly tier: string; readonly decision: string };
  };
  assert.equal(blockedReport.result.status, 'blocked');
  assert.match(blockedReport.result.reason, /Risk policy \(medium\/human-review\)/);
  assert.equal(blockedReport.risk.tier, 'medium');
  assert.equal(blockedReport.risk.decision, 'human-review');
  assert.deepEqual(ghMergeWrites(), []);

  const heldRead = parseSuccess<DispatchRead>(await invokeTask(fx, ['task', 'dispatch', '--json']));
  assert.equal(heldRead.state?.generation, 2);
  assert.equal(heldRead.state?.requests.length, 1);
  assert.equal(heldRead.state?.requests[0]?.status, 'completed');
  const heldItem = await storedTask(readyTask.id);
  if (heldItem.stage !== 'review-passed') assert.fail(`expected review-passed after held merge, got ${heldItem.stage}`);
  assert.deepEqual(heldItem.gate, reviewedItem.gate);
  assert.deepEqual(heldItem.verdict, reviewedItem.verdict);
});
