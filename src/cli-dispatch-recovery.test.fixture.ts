import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import type { DispatchState } from './core/dispatch-state.js';
import { defaultDispatchPath } from './core/dispatch-store.js';
import type { NoticeState } from './core/notice-state.js';
import type { PrWatchTarget } from './core/pr-watch-plan.js';
import type { RoundSnapshot } from './core/round-snapshot.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import type { RankedReady, RoundLedger } from './core/work-round.js';
import type { WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface DispatchRead {
  readonly repo: string;
  readonly state: DispatchState | null;
}

export interface DispatchWrite {
  readonly repo: string;
  readonly changed: boolean;
  readonly state: DispatchState;
}

export interface HostEntry {
  readonly action: 'start' | 'receipt';
  readonly requestId: string;
  readonly receipt: string;
}

export function parseSuccess<T>(result: CliResult): T {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout) as T;
}

export function candidateFor(item: WorkItem, priority: number): RankedReady {
  return {
    id: item.id,
    priority,
    queuedAt: 1,
    dependsOn: [],
    ownedPaths: [`planning/${item.id}.ts`],
    approved: true,
  };
}

export function ledgerFor(item: WorkItem, state: RoundLedger['state']): RoundLedger {
  return {
    id: item.id,
    state,
    stage: 'implement',
    ownedPaths: [`planning/${item.id}.ts`],
  };
}

export function roundSnapshot(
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

export function readHostEntries(path: string): HostEntry[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, 'utf8').trim();
  if (text === '') return [];
  return text.split('\n').map((line) => JSON.parse(line) as HostEntry);
}

export function appendHostEntry(path: string, entry: HostEntry): void {
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

export function hostStartCount(path: string): number {
  return readHostEntries(path).filter((entry) => entry.action === 'start').length;
}

export async function invokePlan(fx: ReturnType<typeof makeFixture>, input: RoundSnapshot): Promise<CliResult> {
  return runCliInProcess(['task', 'plan-next', '--json'], { cwd: fx.repo, env: fx.env, input: JSON.stringify(input) });
}

export async function invokeTask(fx: ReturnType<typeof makeFixture>, argv: readonly string[], input = ''): Promise<CliResult> {
  return runCliInProcess(['--cwd', fx.repo, '--home', fx.home, ...argv], { cwd: fx.repo, env: fx.env, input });
}

export async function seedCompletedDispatchRecovery(t: TestContext) {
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
  await succeeded(action('reserve', {
    requestId,
    taskId: firstItem.id,
    stage: 'implement',
    observedHead: readyHead,
    expiresAt,
  }), true);
  const issued = await succeeded(action('issue', { requestId }), true);
  if (issued.changed) {
    appendHostEntry(hostLog, { action: 'start', requestId, receipt });
    appendHostEntry(hostLog, { action: 'receipt', requestId, receipt });
  }
  await succeeded(action('uncertain', { requestId }), true);
  await succeeded(action('handoff', { nextOwner: ownerB }), true);
  await succeeded(action('confirm', { requestId, receipt }), true);
  await succeeded(action('complete', { requestId, receipt }), true);

  return {
    fx, repo, firstItem, secondItem, tasks, candidates, readyHead, waitingHead,
    pr41, pr42, passedNotice, staleNotice, dispatchPath, hostLog, ownerA, ownerB, requestId, receipt, expiresAt,
  };
}
