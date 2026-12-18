import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { installFakeGh } from './cli-landing.test.fixture.js';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import type { DispatchState } from './core/dispatch-state.js';
import { defaultDispatchPath } from './core/dispatch-store.js';
import { tryCommitAllLooseSync } from './core/git.js';
import type { NoticeState } from './core/notice-state.js';
import type { NextRoundPlan } from './core/next-plan.js';
import type { PrWatchTarget } from './core/pr-watch-plan.js';
import type { RoundSnapshot } from './core/round-snapshot.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import type { RankedReady, RoundLedger } from './core/work-round.js';
import type { WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface DispatchRead {
  readonly repo: string;
  readonly state: DispatchState | null;
}

interface DispatchWrite {
  readonly repo: string;
  readonly changed: boolean;
  readonly state: DispatchState;
}

interface HostEntry {
  readonly action: 'start' | 'receipt';
  readonly requestId: string;
  readonly receipt: string;
}

function parseSuccess<T>(result: CliResult): T {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout) as T;
}

function candidateFor(item: WorkItem, priority: number): RankedReady {
  return {
    id: item.id,
    priority,
    queuedAt: 1,
    dependsOn: [],
    ownedPaths: [`planning/${item.id}.ts`],
    approved: true,
  };
}

function ledgerFor(item: WorkItem, state: RoundLedger['state']): RoundLedger {
  return {
    id: item.id,
    state,
    stage: 'implement',
    ownedPaths: [`planning/${item.id}.ts`],
  };
}

function roundSnapshot(
  repo: string,
  generation: number,
  revision: number,
  candidates: readonly RankedReady[],
  ledger: readonly RoundLedger[],
): RoundSnapshot {
  return {
    schemaVersion: 1,
    repo,
    generation,
    revision,
    now: 100,
    intervalMs: 10,
    watchLimit: 2,
    work: {
      capacity: { design: 1, implement: 2, 'full-check': 1, review: 1, land: 1 },
      workerLimit: 1,
      candidates,
      ledger,
      queued: [],
    },
    watch: { previous: { entries: [], settled: [] }, targets: [], reads: [] },
    notices: { observed: [], delivered: [] },
  };
}

function readHostEntries(path: string): HostEntry[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, 'utf8').trim();
  if (text === '') return [];
  return text.split('\n').map((line) => JSON.parse(line) as HostEntry);
}

function appendHostEntry(path: string, entry: HostEntry): void {
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

function hostStartCount(path: string): number {
  return readHostEntries(path).filter((entry) => entry.action === 'start').length;
}

test('lost dispatch response survives supervisor handoff without a duplicate host start', async (t) => {
  const fx = makeFixture(t);
  for (const title of ['First recovery change', 'Second recovery change']) {
    const added = await invokeTask(fx, ['task', 'add', title, '--change', '--owner', 'worker-a']);
    assert.equal(added.code, 0, added.stderr);
  }
  const store = await loadWorkStore(defaultWorkStorePath(fx.stateDir()));
  assert.equal(store.items.length, 2);
  const [firstItem, secondItem] = store.items;
  assert.ok(firstItem);
  assert.ok(secondItem);
  const tasks = [firstItem, secondItem];
  const candidates = tasks.map((item, index) => candidateFor(item, index + 1));

  const initialRead = parseSuccess<DispatchRead>(await invokeTask(fx, ['task', 'dispatch', '--json']));
  assert.equal(initialRead.state, null);
  const repo = initialRead.repo;
  const readyHead = fx.git(firstItem.binding.worktreeRoot, 'rev-parse', 'HEAD');
  const waitingHead = fx.git(secondItem.binding.worktreeRoot, 'rev-parse', 'HEAD');
  const pr41: PrWatchTarget = { repo, pr: 41, head: readyHead, mergeSha: null };
  const pr42: PrWatchTarget = { repo, pr: 42, head: waitingHead, mergeSha: null };
  const passedNotice: NoticeState = { target: `${repo}#41`, sha: readyHead, attempt: 2, decision: 'passed' };
  const staleNotice: NoticeState = { ...passedNotice, attempt: 1, decision: 'failed' };
  const initialPlan = parseSuccess<NextRoundPlan>(await invokePlan(fx, {
    ...roundSnapshot(repo, 1, 1, candidates, []),
    watch: { previous: { entries: [], settled: [] }, targets: [pr41], reads: [] },
  }));
  assert.equal(initialPlan.status, 'ready');
  assert.equal(initialPlan.work.ready.length, 2);
  assert.deepEqual(new Set(initialPlan.work.ready.map(({ id }) => id)), new Set(tasks.map(({ id }) => id)));
  const readyDecision = initialPlan.work.ready.find(({ reason }) => reason === 'ready');
  const noSlotDecision = initialPlan.work.ready.find(({ reason }) => reason === 'no-slot');
  assert.ok(readyDecision);
  assert.ok(noSlotDecision);
  assert.notEqual(readyDecision.id, noSlotDecision.id);
  assert.deepEqual(initialPlan.work.first, { id: readyDecision.id, stage: 'implement' });
  const readyTask = tasks.find(({ id }) => id === readyDecision.id);
  const waitingTask = tasks.find(({ id }) => id === noSlotDecision.id);
  assert.ok(readyTask);
  assert.ok(waitingTask);
  assert.equal(readyTask.id, firstItem.id);
  assert.equal(waitingTask.id, secondItem.id);
  const initialPr41 = { ...pr41, attempt: 0, nextCheckAt: 100, reason: 'new' as const };
  const initialPr41Output = initialPlan.watch.snapshot.entries.find(({ pr }) => pr === 41);
  assert.ok(initialPr41Output);
  assert.deepEqual(initialPr41Output, initialPr41);
  assert.deepEqual(initialPlan.watch.snapshot.entries, [initialPr41]);
  assert.deepEqual(initialPlan.watch.due, [initialPr41]);

  const worktreeRoots = [fx.repo, readyTask.binding.worktreeRoot, waitingTask.binding.worktreeRoot];
  const statusesBefore = worktreeRoots.map((root) => fx.git(root, 'status', '--porcelain', '--untracked-files=all'));
  const headsBefore = worktreeRoots.map((root) => fx.git(root, 'rev-parse', 'HEAD'));
  const worktreesBefore = fx.git(fx.repo, 'worktree', 'list', '--porcelain');
  const dispatchPath = defaultDispatchPath(fx.stateDir());
  const hostLog = join(fx.root, 'fake-host-receipts.jsonl');
  const ownerA = 'supervisor-a';
  const ownerB = 'supervisor-b';
  let owner = ownerA;
  let generation = 1;

  const invokeAction = (raw: string) => invokeTask(fx, ['task', 'dispatch', '--action=-', '--json'], raw);
  const action = (kind: string, fields: Readonly<Record<string, unknown>> = {}, actor = owner, epoch = generation) =>
    JSON.stringify({ kind, repo, owner: actor, generation: epoch, ...fields });
  const succeeded = async (raw: string, expectedChanged: boolean) => {
    const output = parseSuccess<DispatchWrite>(await invokeAction(raw));
    assert.equal(output.repo, repo);
    assert.equal(output.changed, expectedChanged);
    owner = output.state.owner;
    generation = output.state.generation;
    return output;
  };

  const requestId = 'recovery-request';
  const receipt = `receipt-${requestId}`;
  const expiresAt = Date.now() + 60_000;
  const reservation = action('reserve', {
    requestId,
    taskId: readyTask.id,
    stage: 'implement',
    observedHead: readyHead,
    expiresAt,
  });
  const reserved = await succeeded(reservation, true);
  assert.equal(reserved.state.generation, 1);
  const replayed = await succeeded(reservation, false);
  assert.equal(replayed.state.generation, 1);
  assert.equal(hostStartCount(hostLog), 0);

  const issued = await succeeded(action('issue', { requestId }), true);
  if (issued.changed) {
    appendHostEntry(hostLog, { action: 'start', requestId, receipt });
    appendHostEntry(hostLog, { action: 'receipt', requestId, receipt });
  }
  assert.equal(hostStartCount(hostLog), 1);
  const uncertain = await succeeded(action('uncertain', { requestId }), true);
  assert.equal(uncertain.state.requests.find((request) => request.requestId === requestId)?.status, 'unknown');

  const handoff = await succeeded(action('handoff', { nextOwner: ownerB }), true);
  assert.equal(handoff.state.owner, ownerB);
  assert.equal(handoff.state.generation, 2);

  const recoveredRead = parseSuccess<DispatchRead>(await invokeTask(fx, ['task', 'dispatch', '--json']));
  const recovered = recoveredRead.state;
  assert.ok(recovered);
  assert.equal(recoveredRead.repo, repo);
  assert.equal(recovered.owner, ownerB);
  assert.equal(recovered.generation, 2);
  assert.equal(recovered.requests.find((request) => request.requestId === requestId)?.status, 'unknown');
  owner = recovered.owner;
  generation = recovered.generation;
  const heldBytes = readFileSync(dispatchPath);
  const expectPreservedFailure = (result: CliResult) => {
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.notEqual(result.stderr, '');
    assert.deepEqual(readFileSync(dispatchPath), heldBytes);
  };

  expectPreservedFailure(await invokeAction(action('confirm', { requestId, receipt }, ownerA, 1)));
  expectPreservedFailure(await invokeAction(action('issue', { requestId })));
  expectPreservedFailure(await invokeAction(action('reserve', {
    requestId: `${requestId}-duplicate`,
    taskId: readyTask.id,
    stage: 'implement',
    observedHead: readyHead,
    expiresAt,
  })));
  assert.equal(hostStartCount(hostLog), 1);

  const runningPlan = parseSuccess<NextRoundPlan>(await invokePlan(fx, {
    ...roundSnapshot(repo, generation, 2, candidates, [ledgerFor(readyTask, 'running')]),
    watch: {
      previous: initialPlan.watch.snapshot,
      targets: [pr41, pr42],
      reads: [{ ...pr41, result: 'pending' as const, attempt: initialPr41Output.attempt }],
    },
    notices: { observed: [passedNotice], delivered: initialPlan.notices.delivered },
  }));
  assert.equal(runningPlan.work.ready.find(({ id }) => id === readyTask.id)?.reason, 'registered');
  assert.equal(runningPlan.work.ready.find(({ id }) => id === waitingTask.id)?.reason, 'no-slot');
  assert.equal(runningPlan.work.first, null);
  const waitingPr41 = { ...pr41, attempt: 1, nextCheckAt: 110, reason: 'waiting' as const };
  const newPr42 = { ...pr42, attempt: 0, nextCheckAt: 100, reason: 'new' as const };
  assert.equal(runningPlan.status, 'inspect');
  assert.ok(runningPlan.now < waitingPr41.nextCheckAt);
  const runningPr41Output = runningPlan.watch.snapshot.entries.find(({ pr }) => pr === 41);
  const runningPr42Output = runningPlan.watch.snapshot.entries.find(({ pr }) => pr === 42);
  assert.ok(runningPr41Output);
  assert.ok(runningPr42Output);
  assert.deepEqual(runningPr41Output, waitingPr41);
  assert.deepEqual(runningPr42Output, newPr42);
  assert.deepEqual(runningPlan.watch.snapshot.entries, [waitingPr41, newPr42]);
  assert.deepEqual(runningPlan.watch.due, [runningPr42Output]);
  assert.deepEqual(runningPlan.notices.notify, [passedNotice]);
  assert.deepEqual(runningPlan.notices.delivered, [{ ...passedNotice, receipt: 'unconfirmed' }]);

  const receiptEntry = readHostEntries(hostLog).find((entry) => entry.action === 'receipt' && entry.requestId === requestId);
  assert.ok(receiptEntry);
  const confirmed = await succeeded(action('confirm', { requestId, receipt: receiptEntry.receipt }), true);
  assert.equal(confirmed.state.requests.find((request) => request.requestId === requestId)?.status, 'confirmed');
  const completed = await succeeded(action('complete', { requestId, receipt: receiptEntry.receipt }), true);
  assert.equal(completed.state.requests.find((request) => request.requestId === requestId)?.status, 'completed');

  const releasedPlan = parseSuccess<NextRoundPlan>(await invokePlan(fx, {
    ...roundSnapshot(repo, generation, 3, candidates, [ledgerFor(readyTask, 'done')]),
    watch: {
      previous: runningPlan.watch.snapshot,
      targets: [pr41, pr42],
      reads: [{ ...pr42, result: 'pending' as const, attempt: runningPr42Output.attempt }],
    },
    notices: { observed: [passedNotice, staleNotice], delivered: runningPlan.notices.delivered },
  }));
  assert.equal(releasedPlan.work.ready.find(({ id }) => id === readyTask.id)?.reason, 'registered');
  assert.equal(releasedPlan.work.ready.find(({ id }) => id === waitingTask.id)?.reason, 'ready');
  assert.deepEqual(releasedPlan.work.first, { id: waitingTask.id, stage: 'implement' });
  assert.equal(releasedPlan.status, 'ready');
  const waitingPr42 = { ...pr42, attempt: 1, nextCheckAt: 110, reason: 'waiting' as const };
  assert.deepEqual(releasedPlan.watch.snapshot.entries, [waitingPr41, waitingPr42]);
  assert.deepEqual(releasedPlan.notices.notify, []);
  assert.deepEqual(releasedPlan.notices.delivered, runningPlan.notices.delivered);
  assert.deepEqual(releasedPlan.notices.delivered, [{ ...passedNotice, receipt: 'unconfirmed' }]);
  assert.deepEqual(readHostEntries(hostLog).map((entry) => entry.action), ['start', 'receipt']);
  assert.equal(hostStartCount(hostLog), 1);

  assert.deepEqual(worktreeRoots.map((root) => fx.git(root, 'status', '--porcelain', '--untracked-files=all')), statusesBefore);
  assert.deepEqual(worktreeRoots.map((root) => fx.git(root, 'rev-parse', 'HEAD')), headsBefore);
  assert.equal(fx.git(fx.repo, 'worktree', 'list', '--porcelain'), worktreesBefore);

  const storedTask = async (taskId: string) => {
    const currentStore = await loadWorkStore(defaultWorkStorePath(fx.stateDir()));
    const current = currentStore.items.find(({ id }) => id === taskId);
    assert.ok(current);
    return current;
  };
  const readyRoot = readyTask.binding.worktreeRoot;
  const waitingRoot = waitingTask.binding.worktreeRoot;
  const waitingBeforeImplementation = await storedTask(waitingTask.id);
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
  assert.equal(reviewedItem.gate.headSha, implementedHead);
  assert.equal(reviewedItem.verdict.verifierId, reviewer);
  assert.equal(reviewedItem.verdict.headSha, implementedHead);

  const trunkSha = fx.git(fx.repo, 'rev-parse', 'main');
  const expectedMergeSha = '9'.repeat(40);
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

async function invokePlan(fx: ReturnType<typeof makeFixture>, input: RoundSnapshot): Promise<CliResult> {
  return runCliInProcess(['task', 'plan-next', '--json'], { cwd: fx.repo, env: fx.env, input: JSON.stringify(input) });
}

async function invokeTask(fx: ReturnType<typeof makeFixture>, argv: readonly string[], input = ''): Promise<CliResult> {
  return runCliInProcess(['--cwd', fx.repo, '--home', fx.home, ...argv], { cwd: fx.repo, env: fx.env, input });
}
