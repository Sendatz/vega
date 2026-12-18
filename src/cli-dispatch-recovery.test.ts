import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import type { DispatchState } from './core/dispatch-state.js';
import { defaultDispatchPath } from './core/dispatch-store.js';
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
});

async function invokePlan(fx: ReturnType<typeof makeFixture>, input: RoundSnapshot): Promise<CliResult> {
  return runCliInProcess(['task', 'plan-next', '--json'], { cwd: fx.repo, env: fx.env, input: JSON.stringify(input) });
}

async function invokeTask(fx: ReturnType<typeof makeFixture>, argv: readonly string[], input = ''): Promise<CliResult> {
  return runCliInProcess(['--cwd', fx.repo, '--home', fx.home, ...argv], { cwd: fx.repo, env: fx.env, input });
}
