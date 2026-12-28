import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkBinding, WorkItem, WorkObservation, WorkStore } from '../types.js';
import { admitGate, blockingGateDisplayIds } from './gate-admission.js';
import { createLockOwners, type LockOwners } from './lock-owner.js';
import {
  activeRunIsAlive, assertActiveRunToken, claimActiveRun, clearActiveRun, clearStaleActiveRun, createWork, decodeWorkStore, reconcile,
  type RunLiveness,
} from './work.js';

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-01T01:00:00.000Z';
const BINDING: WorkBinding = {
  ownership: 'vega', worktreeRoot: '/tmp/task', branch: 'svega/task-1', baseRef: 'refs/heads/main', baseSha: 'a'.repeat(40),
};
const COMMITTED: WorkObservation = {
  worktreeExists: true, branchHeadSha: 'b'.repeat(40), clean: true, remote: { available: false, reason: 'offline' },
};
const created = createWork({ title: 'Task', kind: 'change', ownerId: 'owner', binding: BINDING }, 'task-1', NOW);
const building = reconcile(created, COMMITTED, NOW).item;

const RUN_PID = process.pid;
const OTHER_PID = RUN_PID + 1;
const BOOT = '11111111-2222-3333-4444-555555555555';
const DOMAIN = `v1 ${BOOT} pid:[1] time:[1]`;
const CLAIM = `${DOMAIN} 500`;
const [PROC_FS, TMPFS] = [0x9fa0, 0x01021994];

const stat = (pid: number, start: string): string =>
  `${pid} (node) S ${Array.from({ length: 18 }, () => '1').join(' ')} ${start} 0 0\n`;

interface Host {
  readonly platform?: NodeJS.Platform;
  readonly pid?: number;
  readonly runStart?: string;
  readonly alive?: boolean;
  readonly bootFs?: number;
  readonly proc?: Readonly<Record<string, string | undefined>>;
}

function ownersOn({ platform = 'linux', pid = OTHER_PID, runStart = '500', alive = true, bootFs = PROC_FS, proc = {} }: Host = {}): LockOwners {
  const files: Readonly<Record<string, string | undefined>> = {
    'sys/kernel/random/boot_id': `${BOOT}\n`,
    'self/ns/pid': 'pid:[1]',
    'self/ns/time': 'time:[1]',
    'self/stat': stat(pid, pid === RUN_PID ? runStart : '700'),
    'self/status': `Name:\tnode\nNSpid:\t${pid}\n`,
    [`${RUN_PID}/stat`]: stat(RUN_PID, runStart),
    ...proc,
  };
  const read = (path: string): string => {
    const content = files[path.replace('/proc/', '')];
    if (content === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return content;
  };
  return createLockOwners({ platform, pid, pidIsAlive: () => alive, read, link: read, fsType: () => bootFs });
}

const judgedBy = (owners: LockOwners): RunLiveness => (pid, evidence) => activeRunIsAlive(pid, evidence, owners);
const original = ownersOn({ pid: RUN_PID });
const claimedRun = (kind: 'repro' | 'gate' = 'gate'): WorkItem =>
  claimActiveRun(kind === 'gate' ? building : created, kind, RUN_PID, 'old', NOW, judgedBy(original), original);

function withEvidence(ownerEvidence: string): WorkItem {
  return { ...building, activeRun: { kind: 'gate', pid: RUN_PID, token: 'old', startedAt: NOW, ownerEvidence } };
}

function storeOf(...items: readonly WorkItem[]): WorkStore {
  return { version: 1, updatedAt: LATER, nextSeq: items.length + 1, items };
}

const withId = (item: WorkItem, id: string): WorkItem => ({ ...item, id });

function assertHeld(item: WorkItem, isAlive: RunLiveness, label: string): void {
  assert.deepEqual(blockingGateDisplayIds(storeOf(item), 'task-2', isAlive), ['task-1'], label);
  assert.strictEqual(clearStaleActiveRun(item, isAlive), item, label);
  assert.throws(() => claimActiveRun(item, 'gate', OTHER_PID, 'new', LATER, isAlive), /has an active gate run/, label);
}

function assertReleased(item: WorkItem, isAlive: RunLiveness, label: string): void {
  assert.deepEqual(blockingGateDisplayIds(storeOf(item), 'task-2', isAlive), [], label);
  assert.equal(clearStaleActiveRun(item, isAlive).activeRun, undefined, label);
  const next = claimActiveRun(item, 'gate', OTHER_PID, 'new', LATER, isAlive);
  assert.doesNotThrow(() => assertActiveRunToken(next, 'new'), label);
  assert.throws(() => assertActiveRunToken(next, 'old'), /changed concurrently/, label);
}

test('a claim records the verified identity of its own process and survives decoding', () => {
  for (const kind of ['repro', 'gate'] as const) {
    const claimed = claimedRun(kind);
    assert.deepEqual(claimed.activeRun, { kind, pid: RUN_PID, token: 'old', startedAt: NOW, ownerEvidence: CLAIM });
    assert.deepEqual(decodeWorkStore(storeOf(claimed)), storeOf(claimed));
  }
});

test('a claim records no identity for another process or an unverified boot', () => {
  const cases: readonly (readonly [string, number, LockOwners])[] = [
    ['another process', OTHER_PID, original],
    ['a masked boot ID', RUN_PID, ownersOn({ pid: RUN_PID, bootFs: TMPFS })],
    ['an unreadable process start', RUN_PID, ownersOn({ pid: RUN_PID, proc: { 'self/stat': undefined } })],
    ['another platform', RUN_PID, ownersOn({ pid: RUN_PID, platform: 'darwin' })],
  ];
  for (const [label, pid, owners] of cases) {
    const { activeRun } = claimActiveRun(building, 'gate', pid, 'run', NOW, () => true, owners);
    assert.deepEqual(activeRun, { kind: 'gate', pid, token: 'run', startedAt: NOW }, label);
  }
});

test('a reused PID releases the earlier run for every claimant', () => {
  for (const pid of [RUN_PID, OTHER_PID]) {
    for (const kind of ['repro', 'gate'] as const) {
      assertReleased(claimedRun(kind), judgedBy(ownersOn({ pid, runStart: '900' })), `${kind} seen by ${pid}`);
    }
  }
});

test('a restarted process with the same PID claims with its own identity', () => {
  const restarted = ownersOn({ pid: RUN_PID, runStart: '900' });
  const next = claimActiveRun(claimedRun(), 'gate', RUN_PID, 'new', LATER, judgedBy(restarted), restarted);
  assert.equal(next.activeRun?.ownerEvidence, `${DOMAIN} 900`);
  assertHeld(next, judgedBy(restarted), 'restarted owner');
  assert.throws(() => assertActiveRunToken(next, 'old'), /changed concurrently/);
});

test('a dead owner in the same domain releases its run', () => {
  assertReleased(claimedRun(), judgedBy(ownersOn({ alive: false })), 'dead owner');
});

test('a live owner or one that cannot be ruled out keeps its run', () => {
  const cases: readonly (readonly [string, Host])[] = [
    ['the owner itself', { pid: RUN_PID }],
    ['the owner seen by another process', {}],
    ['a hidden process', { proc: { [`${RUN_PID}/stat`]: undefined } }],
    ['a malformed process status', { proc: { [`${RUN_PID}/stat`]: `${RUN_PID} (node) S 1` } }],
    ['/proc from an outer namespace', { runStart: '900', proc: { 'self/status': `NSpid:\t9000\t${OTHER_PID}\n` } }],
  ];
  for (const [label, host] of cases) assertHeld(claimedRun(), judgedBy(ownersOn(host)), label);
});

test('an owner from an unverifiable domain keeps its run whether or not its PID is visible', () => {
  const cases: readonly (readonly [string, string, Host])[] = [
    ['another boot', CLAIM.replace('1111', '9999'), {}],
    ['another PID namespace', CLAIM.replace('pid:[1]', 'pid:[2]'), {}],
    ['another time namespace', CLAIM.replace('time:[1]', 'time:[2]'), {}],
    ['malformed evidence', DOMAIN, {}],
    ['a masked local boot ID', CLAIM, { bootFs: TMPFS }],
    ['another platform', CLAIM, { platform: 'darwin' }],
  ];
  for (const [label, evidence, host] of cases) {
    for (const alive of [true, false]) {
      assertHeld(withEvidence(evidence), judgedBy(ownersOn({ ...host, runStart: '900', alive })), `${label}, alive ${alive}`);
    }
  }
});

test('a run without evidence still depends only on its PID', () => {
  const legacy: WorkItem = { ...building, activeRun: { kind: 'gate', pid: RUN_PID, token: 'old', startedAt: NOW } };
  assert.deepEqual(decodeWorkStore(storeOf(legacy)), storeOf(legacy));
  assertHeld(legacy, judgedBy(ownersOn({ runStart: '900' })), 'live PID');
  assertHeld(legacy, (pid: number) => pid === RUN_PID, 'live PID callback');
  assertReleased(legacy, (pid: number) => pid !== RUN_PID, 'dead PID callback');
});

test('an admitted gate retires only stale open peer gate claims with one liveness read each', () => {
  const stale = claimedRun();
  const claimant = withId(claimedRun(), 'task-2');
  const repro = withId(claimedRun('repro'), 'task-3');
  const stopped = {
    ...withId(claimedRun(), 'task-4'),
    stage: 'stopped', stoppedFrom: 'in-progress', stop: { reason: 'user-requested-stop', note: '', at: NOW },
  } as WorkItem;
  const idle = withId(building, 'task-5');
  const store = storeOf(stale, claimant, repro, stopped, idle);
  const before = structuredClone(store);
  const isAlive = judgedBy(ownersOn({ runStart: '900' }));
  let reads = 0;
  const admission = admitGate(store, 'task-2', (pid, evidence) => {
    reads += 1;
    return isAlive(pid, evidence);
  });
  assert.deepEqual(admission, { blockingTasks: [], items: [clearActiveRun(stale), claimant, repro, stopped, idle] });
  assert.equal(reads, 1);
  assert.deepEqual(store, before);
});

test('a waiting gate leaves stale peer claims untouched beside a live or ambiguous one', () => {
  const live = withId(withEvidence(`${DOMAIN} 900`), 'task-3');
  const foreign = withId(withEvidence(CLAIM.replace('pid:[1]', 'pid:[2]')), 'task-3');
  const cases: readonly (readonly [string, WorkItem, Host])[] = [
    ['live peer', live, { runStart: '900' }],
    ['foreign peer with a visible PID', foreign, { runStart: '900' }],
    ['foreign peer with an absent PID', foreign, { alive: false }],
  ];
  for (const [label, peer, host] of cases) {
    const store = storeOf(claimedRun(), withId(building, 'task-2'), peer);
    const admission = admitGate(store, 'task-2', judgedBy(ownersOn(host)));
    assert.deepEqual(admission.blockingTasks, ['task-3'], label);
    assert.strictEqual(admission.items, store.items, label);
  }
});

test('a legacy peer gate claim is retired only when its PID is dead', () => {
  const legacy: WorkItem = { ...building, activeRun: { kind: 'gate', pid: RUN_PID, token: 'old', startedAt: NOW } };
  const store = storeOf(legacy, withId(building, 'task-2'));
  assert.strictEqual(admitGate(store, 'task-2', () => true).items, store.items);
  assert.deepEqual(admitGate(store, 'task-2', () => false), { blockingTasks: [], items: [clearActiveRun(legacy), store.items[1]] });
});

test('a store with evidence that is not text is rejected', () => {
  const claimed = claimedRun();
  const items = [{ ...claimed, activeRun: { ...claimed.activeRun, ownerEvidence: 500 } }];
  assert.equal(decodeWorkStore({ ...storeOf(claimed), items }), undefined);
});
