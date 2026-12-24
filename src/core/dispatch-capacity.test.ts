import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { advanceDispatch, initialDispatch, isDispatchState, type DispatchAction, type DispatchRequest, type DispatchState } from './dispatch-state.js';
import { defaultDispatchPath, loadDispatch, updateDispatch } from './dispatch-store.js';
import { waitForInProcessLockContention } from './lock.js';

const REPO = 'repo-a';
const HEAD = 'a'.repeat(40);
const EXPIRY = 200;
const HELD = ['reserved', 'issued', 'unknown', 'confirmed'] as const;

function entry(n: number, status: DispatchRequest['status'], stage: DispatchRequest['stage'] = 'full-check'): DispatchRequest {
  return {
    requestId: `request-${n}`, taskId: `task-${n}`, stage, observedHead: HEAD, expiresAt: EXPIRY, status,
    ...(status === 'confirmed' || status === 'completed' ? { receipt: `receipt-${n}` } : {}),
  };
}

function ledger(...requests: readonly DispatchRequest[]): DispatchState {
  const state = { ...initialDispatch(REPO, 'owner-a'), requests };
  assert.equal(isDispatchState(state), true);
  return state;
}

function reserve(n: number, stage: DispatchRequest['stage'] = 'full-check', now = 100, expiresAt = EXPIRY): DispatchAction {
  return {
    kind: 'reserve', repo: REPO, owner: 'owner-a', generation: 1, requestId: `request-${n}`, taskId: `task-${n}`,
    stage, observedHead: HEAD, expiresAt, now,
  };
}

function timed(kind: 'issue' | 'expire', n: number, now = 100): DispatchAction {
  return { kind, repo: REPO, owner: 'owner-a', generation: 1, requestId: `request-${n}`, now };
}

function receipted(kind: 'confirm' | 'complete', n: number): DispatchAction {
  return { kind, repo: REPO, owner: 'owner-a', generation: 1, requestId: `request-${n}`, receipt: `receipt-${n}` };
}

function statuses(state: DispatchState | undefined): readonly string[] {
  return state?.requests.map((request) => request.status) ?? [];
}

function heldBy(n: number, status: string): RegExp {
  return new RegExp(`^Error: Full-check slot is held by task-${n} \\(${status}\\); .+ before retrying$`, 'u');
}

async function fixture(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'svega-dispatch-capacity-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('every held full-check blocks another task but not its own replay or other stages', () => {
  for (const status of HELD) {
    const state = ledger(entry(1, status));
    assert.throws(() => advanceDispatch(state, reserve(2)), heldBy(1, status));
    assert.deepEqual(advanceDispatch(state, reserve(1)), state);
    for (const stage of ['design', 'implement', 'review', 'land'] as const) {
      assert.deepEqual(statuses(advanceDispatch(state, reserve(2, stage))), [status, 'reserved']);
    }
  }
  for (const stage of ['design', 'implement', 'review', 'land'] as const) {
    assert.deepEqual(statuses(advanceDispatch(ledger(entry(1, 'issued', stage)), reserve(2))), ['issued', 'reserved']);
  }
});

test('a lapsed reservation keeps the slot until it is expired', () => {
  const state = ledger(entry(1, 'reserved'));
  const late = reserve(2, 'full-check', EXPIRY, EXPIRY + 100);
  assert.throws(() => advanceDispatch(state, late), heldBy(1, 'reserved'));
  const released = advanceDispatch(state, timed('expire', 1, EXPIRY));
  assert.deepEqual(statuses(advanceDispatch(released, late)), ['released', 'reserved']);
});

test('completion frees the slot without reopening the completed task', () => {
  const state = advanceDispatch(ledger(entry(1, 'confirmed')), receipted('complete', 1));
  assert.throws(() => advanceDispatch(state, { ...reserve(1), requestId: 'request-9' } as DispatchAction), /Invalid dispatch transition/u);
  assert.deepEqual(statuses(advanceDispatch(state, reserve(2))), ['completed', 'reserved']);
});

test('legacy excess reservations issue one at a time in ledger order', () => {
  let state = ledger(entry(3, 'reserved'), entry(1, 'reserved'), entry(2, 'reserved', 'implement'));
  assert.throws(() => advanceDispatch(state, timed('issue', 1)), heldBy(3, 'reserved'));
  assert.deepEqual(advanceDispatch(state, reserve(1)), state);
  assert.deepEqual(statuses(advanceDispatch(state, timed('issue', 2))), ['reserved', 'reserved', 'issued']);
  state = advanceDispatch(state, timed('issue', 3));
  assert.throws(() => advanceDispatch(state, timed('issue', 1)), heldBy(3, 'issued'));
  state = advanceDispatch(state, receipted('confirm', 3));
  assert.throws(() => advanceDispatch(state, timed('issue', 1)), heldBy(3, 'confirmed'));
  state = advanceDispatch(advanceDispatch(state, receipted('complete', 3)), timed('issue', 1));
  assert.deepEqual(statuses(state), ['completed', 'issued', 'reserved']);
});

test('a later active full-check blocks an earlier legacy reservation until it finishes', () => {
  for (const status of ['issued', 'unknown', 'confirmed'] as const) {
    let state = ledger(entry(1, 'reserved'), entry(2, status));
    assert.throws(() => advanceDispatch(state, timed('issue', 1)), heldBy(2, status));
    state = advanceDispatch(advanceDispatch(state, receipted('confirm', 2)), receipted('complete', 2));
    assert.deepEqual(statuses(advanceDispatch(state, timed('issue', 1))), ['issued', 'completed']);
  }
});

test('several legacy active full-checks can each reconcile and finish', () => {
  let state = ledger(entry(1, 'issued'), entry(2, 'issued'), entry(3, 'reserved'));
  state = advanceDispatch(state, timed('expire', 2, EXPIRY));
  assert.deepEqual(statuses(state), ['issued', 'unknown', 'reserved']);
  for (const n of [2, 1]) {
    assert.throws(() => advanceDispatch(state, timed('issue', 3)), /^Error: Full-check slot is held by task-/u);
    state = advanceDispatch(advanceDispatch(state, receipted('confirm', n)), receipted('complete', n));
  }
  assert.deepEqual(statuses(advanceDispatch(state, timed('issue', 3))), ['completed', 'completed', 'issued']);
});

test('a competing reservation waiting on the lock is refused without verification or a write', async (t) => {
  const evidenceDir = await fixture(t);
  const base = { evidenceDir, repo: REPO, clock: () => 100 };
  let losingCalls = 0;
  let losing: Promise<unknown> | undefined;
  await updateDispatch({
    ...base, action: reserve(1), verifyTarget: async () => {
      const contended = waitForInProcessLockContention(evidenceDir, 'work');
      losing = assert.rejects(
        updateDispatch({ ...base, action: reserve(2), verifyTarget: async () => { losingCalls += 1; } }),
        heldBy(1, 'reserved'),
      );
      await contended;
    },
  });
  const winner = await readFile(defaultDispatchPath(evidenceDir));
  assert.ok(losing);
  await losing;
  assert.equal(losingCalls, 0);
  assert.deepEqual(await readFile(defaultDispatchPath(evidenceDir)), winner);
  assert.deepEqual(statuses(await loadDispatch(evidenceDir, REPO)), ['reserved']);
});

test('a persisted legacy ledger refuses out-of-order issue and recovers through expiry', async (t) => {
  const evidenceDir = await fixture(t);
  const path = defaultDispatchPath(evidenceDir);
  await writeFile(path, JSON.stringify(ledger(entry(1, 'reserved'), { ...entry(2, 'reserved'), expiresAt: EXPIRY + 100 })));
  const before = await readFile(path);
  let calls = 0;
  const update = (action: DispatchAction) => updateDispatch({
    evidenceDir, repo: REPO, action, clock: () => EXPIRY, verifyTarget: async () => { calls += 1; },
  });
  await assert.rejects(update(timed('issue', 2)), heldBy(1, 'reserved'));
  assert.equal(calls, 0);
  assert.deepEqual(await readFile(path), before);
  await update(timed('expire', 1));
  await update(timed('issue', 2));
  assert.equal(calls, 1);
  assert.deepEqual(statuses(await loadDispatch(evidenceDir, REPO)), ['released', 'issued']);
});
