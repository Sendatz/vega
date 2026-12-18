import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import type { DispatchState } from './core/dispatch-state.js';
import { defaultDispatchPath } from './core/dispatch-store.js';
import type { NextRoundPlan } from './core/next-plan.js';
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

function candidateFor(item: WorkItem): RankedReady {
  return {
    id: item.id,
    priority: 1,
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
  const candidates = tasks.map(candidateFor);

  const initialRead = parseSuccess<DispatchRead>(await invokeTask(fx, ['task', 'dispatch', '--json']));
  assert.equal(initialRead.state, null);
  const repo = initialRead.repo;
  const initialPlan = parseSuccess<NextRoundPlan>(await invokePlan(fx, roundSnapshot(repo, 1, 1, candidates, [])));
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

  const readyHead = fx.git(readyTask.binding.worktreeRoot, 'rev-parse', 'HEAD');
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

  const runningPlan = parseSuccess<NextRoundPlan>(await invokePlan(fx, roundSnapshot(repo, generation, 2, candidates, [ledgerFor(readyTask, 'running')])));
  assert.equal(runningPlan.work.ready.find(({ id }) => id === readyTask.id)?.reason, 'registered');
  assert.equal(runningPlan.work.ready.find(({ id }) => id === waitingTask.id)?.reason, 'no-slot');
  assert.equal(runningPlan.work.first, null);

  const receiptEntry = readHostEntries(hostLog).find((entry) => entry.action === 'receipt' && entry.requestId === requestId);
  assert.ok(receiptEntry);
  const confirmed = await succeeded(action('confirm', { requestId, receipt: receiptEntry.receipt }), true);
  assert.equal(confirmed.state.requests.find((request) => request.requestId === requestId)?.status, 'confirmed');
  const completed = await succeeded(action('complete', { requestId, receipt: receiptEntry.receipt }), true);
  assert.equal(completed.state.requests.find((request) => request.requestId === requestId)?.status, 'completed');

  const releasedPlan = parseSuccess<NextRoundPlan>(await invokePlan(fx, roundSnapshot(repo, generation, 3, candidates, [ledgerFor(readyTask, 'done')])));
  assert.equal(releasedPlan.work.ready.find(({ id }) => id === readyTask.id)?.reason, 'registered');
  assert.equal(releasedPlan.work.ready.find(({ id }) => id === waitingTask.id)?.reason, 'ready');
  assert.deepEqual(releasedPlan.work.first, { id: waitingTask.id, stage: 'implement' });
  assert.equal(releasedPlan.status, 'ready');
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
