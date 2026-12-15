import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceDispatch, initialDispatch, isDispatchState, type DispatchAction, type DispatchRequest, type DispatchState } from './dispatch-state.js';

const REPO = 'repo';
const OWNER = 'worker-a';
const HEAD = 'a'.repeat(40);
const NEXT_HEAD = 'b'.repeat(64);

function step(state: DispatchState, action: DispatchAction): DispatchState {
  const next = advanceDispatch(state, action);
  assert.ok(Object.isFrozen(next));
  assert.ok(Object.isFrozen(next.requests));
  for (const request of next.requests) assert.ok(Object.isFrozen(request));
  return JSON.parse(JSON.stringify(next)) as DispatchState;
}

function action<K extends DispatchAction['kind']>(
  state: DispatchState,
  kind: K,
  fields: Omit<Extract<DispatchAction, { kind: K }>, 'kind' | 'repo' | 'owner' | 'generation'>,
): Extract<DispatchAction, { kind: K }> {
  return { kind, repo: state.repo, owner: state.owner, generation: state.generation, ...fields } as Extract<DispatchAction, { kind: K }>;
}

function reserve(
  state: DispatchState,
  requestId: string,
  taskId: string,
  stage: 'design' | 'implement' | 'full-check' | 'review' | 'land' = 'implement',
  observedHead = HEAD,
  expiresAt = 100,
  now = 10,
): DispatchState {
  return step(state, action(state, 'reserve', { requestId, taskId, stage, observedHead, expiresAt, now }));
}

function runToIssued(state: DispatchState, requestId: string): DispatchState {
  const current = state.requests.find((request) => request.requestId === requestId);
  assert.ok(current);
  return step(state, action(state, 'issue', { requestId, now: 20 }));
}

test('generation and ownership handoff invalidate a stale coordinator and retain requests', () => {
  let state = initialDispatch(REPO, OWNER);
  state = reserve(state, 'request-1', 'task-1');
  const stale = action(state, 'issue', { requestId: 'request-1', now: 20 });
  state = step(state, action(state, 'handoff', { nextOwner: 'worker-b' }));
  assert.equal(state.generation, 2);
  assert.equal(state.owner, 'worker-b');
  assert.equal(state.requests[0]?.status, 'reserved');
  assert.throws(() => advanceDispatch(state, stale), Error);
  state = step(state, action(state, 'issue', { requestId: 'request-1', now: 20 }));
  assert.equal(state.requests[0]?.status, 'issued');
});

test('reservation replay is idempotent and does not emit another issue', () => {
  let state = initialDispatch(REPO, OWNER);
  const original = state;
  state = reserve(state, 'request-1', 'task-1');
  assert.throws(() => reserve(state, 'request-1', 'task-2'), Error);
  const reservation = state;
  state = reserve(state, 'request-1', 'task-1');
  assert.deepEqual(state, reservation);
  assert.notEqual(state, original);
  state = runToIssued(state, 'request-1');
  assert.throws(() => advanceDispatch(state, action(state, 'issue', { requestId: 'request-1', now: 21 })), Error);
});

test('task uniqueness spans stage and head while independent tasks remain parallel', () => {
  let state = initialDispatch(REPO, OWNER);
  state = reserve(state, 'request-1', 'task-1');
  assert.throws(() => reserve(state, 'request-2', 'task-1', 'review', NEXT_HEAD), Error);
  state = reserve(state, 'request-3', 'task-2', 'review', NEXT_HEAD);
  assert.equal(state.requests.length, 2);
});

test('reserved request releases at the exact expiry and can retry only with a fresh id', () => {
  let state = initialDispatch(REPO, OWNER);
  state = reserve(state, 'request-1', 'task-1');
  assert.throws(() => advanceDispatch(state, action(state, 'issue', { requestId: 'request-1', now: 100 })), Error);
  state = step(state, action(state, 'expire', { requestId: 'request-1', now: 100 }));
  assert.equal(state.requests[0]?.status, 'released');
  assert.throws(() => reserve(state, 'request-1', 'task-1'), Error);
  state = reserve(state, 'request-2', 'task-1');
  assert.equal(state.requests[1]?.status, 'reserved');
});

test('issued expiry and uncertainty become unknown and require receipt confirmation', () => {
  let state = initialDispatch(REPO, OWNER);
  state = reserve(state, 'request-1', 'task-1');
  state = runToIssued(state, 'request-1');
  state = step(state, action(state, 'expire', { requestId: 'request-1', now: 100 }));
  assert.equal(state.requests[0]?.status, 'unknown');
  assert.throws(() => advanceDispatch(state, action(state, 'complete', { requestId: 'request-1', receipt: 'opaque' })), Error);
  state = step(state, action(state, 'confirm', { requestId: 'request-1', receipt: ' opaque receipt ' }));
  assert.equal(state.requests[0]?.status, 'confirmed');
  assert.equal(state.requests[0]?.receipt, ' opaque receipt ');
  state = step(state, action(state, 'complete', { requestId: 'request-1', receipt: ' opaque receipt ' }));
  assert.equal(state.requests[0]?.status, 'completed');
  assert.equal(state.requests[0]?.receipt, ' opaque receipt ');
});

test('uncertain issued work remains held and same receipt replays are idempotent', () => {
  let state = initialDispatch(REPO, OWNER);
  state = reserve(state, 'request-1', 'task-1');
  state = runToIssued(state, 'request-1');
  state = step(state, action(state, 'uncertain', { requestId: 'request-1' }));
  assert.equal(state.requests[0]?.status, 'unknown');
  state = step(state, action(state, 'uncertain', { requestId: 'request-1' }));
  state = step(state, action(state, 'confirm', { requestId: 'request-1', receipt: 'receipt' }));
  const confirmed = state;
  state = step(state, action(state, 'confirm', { requestId: 'request-1', receipt: 'receipt' }));
  assert.deepEqual(state, confirmed);
  state = step(state, action(state, 'complete', { requestId: 'request-1', receipt: 'receipt' }));
  const completed = state;
  state = step(state, action(state, 'complete', { requestId: 'request-1', receipt: 'receipt' }));
  assert.deepEqual(state, completed);
  assert.throws(() => advanceDispatch(state, action(state, 'complete', { requestId: 'request-1', receipt: 'other' })), Error);
  assert.throws(() => reserve(state, 'request-2', 'task-1'), Error);
  state = reserve(state, 'request-3', 'task-1', 'implement', NEXT_HEAD);
  assert.equal(state.requests.at(-1)?.status, 'reserved');
  state = step(state, action(state, 'expire', { requestId: 'request-3', now: 100 }));
  state = reserve(state, 'request-4', 'task-1', 'review', HEAD);
  assert.equal(state.requests.at(-1)?.stage, 'review');
});

test('issued work can be confirmed directly and impossible completed duplicates are rejected', () => {
  let state = initialDispatch(REPO, OWNER);
  state = reserve(state, 'request-1', 'task-1');
  state = runToIssued(state, 'request-1');
  state = step(state, action(state, 'confirm', { requestId: 'request-1', receipt: 'receipt' }));
  state = step(state, action(state, 'complete', { requestId: 'request-1', receipt: 'receipt' }));
  const completed = state.requests[0];
  assert.ok(completed);
  for (const status of ['reserved', 'issued', 'unknown', 'confirmed'] as const) {
    const held: DispatchRequest = {
      requestId: `held-${status}`,
      taskId: completed.taskId,
      stage: completed.stage,
      observedHead: completed.observedHead,
      expiresAt: completed.expiresAt,
      status,
      ...(status === 'confirmed' ? { receipt: 'held-receipt' } : {}),
    };
    assert.equal(isDispatchState({ ...state, requests: [completed, held] }), false);
    assert.equal(isDispatchState({ ...state, requests: [held, completed] }), false);
    assert.equal(isDispatchState({ ...state, requests: [completed, { ...held, stage: 'land' }] }), true);
    assert.equal(isDispatchState({ ...state, requests: [completed, { ...held, observedHead: NEXT_HEAD }] }), true);
  }
});

test('duplicate receipt across requests is refused and released records remain retained', () => {
  let state = initialDispatch(REPO, OWNER);
  state = reserve(state, 'request-1', 'task-1');
  state = runToIssued(state, 'request-1');
  state = step(state, action(state, 'uncertain', { requestId: 'request-1' }));
  state = step(state, action(state, 'confirm', { requestId: 'request-1', receipt: 'receipt' }));
  state = reserve(state, 'request-2', 'task-2');
  state = runToIssued(state, 'request-2');
  assert.throws(() => advanceDispatch(state, action(state, 'confirm', { requestId: 'request-2', receipt: 'receipt' })), Error);
  const beforeExpire = state;
  state = step(state, action(state, 'expire', { requestId: 'request-2', now: 100 }));
  assert.equal(state.requests.length, beforeExpire.requests.length);
});

test('handoff retains state and safe generation overflow is rejected', () => {
  const state = initialDispatch(REPO, OWNER);
  const handoff = action(state, 'handoff', { nextOwner: 'worker-b' });
  assert.deepEqual(step(state, handoff), { ...state, owner: 'worker-b', generation: 2 });
  const overflow = { ...state, generation: Number.MAX_SAFE_INTEGER } as DispatchState;
  assert.throws(() => advanceDispatch(overflow, { ...handoff, generation: Number.MAX_SAFE_INTEGER }), Error);
});

test('invalid and extra JavaScript input is rejected without allowing status injection', () => {
  const state = initialDispatch(REPO, OWNER);
  for (const [repo, owner] of [[' ', OWNER], [REPO, 'bad\nowner']] as const) {
    assert.throws(() => initialDispatch(repo, owner), Error);
  }
  const invalids: readonly unknown[] = [
    { ...action(state, 'reserve', { requestId: 'r', taskId: 'task-1', stage: 'implement', observedHead: HEAD, expiresAt: 100, now: 10 }),
      status: 'issued' },
    action(state, 'reserve', { requestId: 'r', taskId: 'task-01', stage: 'implement', observedHead: HEAD, expiresAt: 100, now: 10 }),
    action(state, 'reserve', { requestId: ' ', taskId: 'task-1', stage: 'implement', observedHead: HEAD, expiresAt: 100, now: 10 }),
    action(state, 'reserve', { requestId: 'r', taskId: 'task-1', stage: 'implement', observedHead: HEAD, expiresAt: 100, now: -1 }),
    action(state, 'confirm', { requestId: 'r', receipt: '' }),
    action(state, 'reserve', { requestId: 'r', taskId: 'task-1', stage: 'implement', observedHead: HEAD.toUpperCase(), expiresAt: 100, now: 10 }),
    action(state, 'reserve', { requestId: 'r', taskId: 'task-1', stage: 'implement', observedHead: '0'.repeat(40), expiresAt: 100, now: 10 }),
    action(state, 'reserve', { requestId: 'r', taskId: 'task-1', stage: 'implement', observedHead: HEAD, expiresAt: 10, now: 10 }),
    action(state, 'reserve', { requestId: 'r', taskId: 'task-1', stage: 'implement', observedHead: HEAD, expiresAt: Number.MAX_SAFE_INTEGER + 1, now: 10 }),
    action(state, 'uncertain', { requestId: 'r', extra: true } as never),
  ];
  for (const invalid of invalids) assert.throws(() => advanceDispatch(state, invalid as DispatchAction), Error);
  assert.throws(() => advanceDispatch(state, { ...action(state, 'handoff', { nextOwner: OWNER }), owner: 'other' }), Error);
});

test('state, requests, and nested request records are frozen', () => {
  const initial = initialDispatch(REPO, OWNER);
  assert.ok(Object.isFrozen(initial));
  assert.ok(Object.isFrozen(initial.requests));
  const state = advanceDispatch(initial, action(initial, 'reserve', {
    requestId: 'request-1', taskId: 'task-1', stage: 'implement', observedHead: HEAD, expiresAt: 100, now: 10,
  }));
  assert.ok(Object.isFrozen(state));
  assert.ok(Object.isFrozen(state.requests));
  assert.ok(Object.isFrozen(state.requests[0]));
  assert.equal(Reflect.set(state.requests, '0', state.requests[0]), false);
});

test('shared state validation accepts JSON snapshots and rejects malformed snapshots', () => {
  const state = reserve(initialDispatch(REPO, OWNER), 'request-1', 'task-1');
  assert.equal(isDispatchState(JSON.parse(JSON.stringify(state)) as unknown), true);
  assert.equal(isDispatchState({ ...state, generation: 0 }), false);
  assert.equal(isDispatchState({ ...state, requests: [{ ...state.requests[0], status: 'issued', receipt: 'x' }] }), false);
});
