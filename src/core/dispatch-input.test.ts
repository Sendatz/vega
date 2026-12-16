import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceDispatch, initialDispatch, parseDispatchAction, type DispatchAction, type DispatchState } from './dispatch-state.js';

const HEAD = 'a'.repeat(40);

function rawAction(state: DispatchState, kind: string, fields: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({ kind, repo: state.repo, owner: state.owner, generation: state.generation, ...fields });
}

function withClock(action: DispatchAction, now: number): DispatchAction {
  if (action.kind === 'reserve' || action.kind === 'issue' || action.kind === 'expire') return { ...action, now };
  return action;
}

test('parses all seven variants and preserves transition behavior', () => {
  let state = initialDispatch('repo', 'worker-a');
  const handoff = parseDispatchAction(rawAction(state, 'handoff', { nextOwner: 'worker-b' }));
  state = advanceDispatch(state, handoff);
  assert.equal(state.owner, 'worker-b');

  const reserveRaw = rawAction(state, 'reserve', {
    requestId: 'request-1', taskId: 'task-1', stage: 'implement', observedHead: HEAD, expiresAt: 100,
  });
  const reserve = parseDispatchAction(reserveRaw);
  assert.equal(reserve.kind, 'reserve');
  if (reserve.kind !== 'reserve') assert.fail();
  assert.equal(reserve.now, 0);
  state = advanceDispatch(state, reserve);

  const issue = parseDispatchAction(rawAction(state, 'issue', { requestId: 'request-1' }));
  assert.equal(issue.kind, 'issue');
  if (issue.kind !== 'issue') assert.fail();
  assert.equal(issue.now, 0);
  state = advanceDispatch(state, withClock(issue, 20));

  state = advanceDispatch(state, parseDispatchAction(rawAction(state, 'uncertain', { requestId: 'request-1' })));
  const receipt = 'receipt: "quoted" \\ café';
  state = advanceDispatch(state, parseDispatchAction(rawAction(state, 'confirm', { requestId: 'request-1', receipt })));
  state = advanceDispatch(state, parseDispatchAction(rawAction(state, 'complete', { requestId: 'request-1', receipt })));
  assert.equal(state.requests[0]?.status, 'completed');

  let expiring = initialDispatch('repo', 'worker-a');
  expiring = advanceDispatch(expiring, parseDispatchAction(rawAction(expiring, 'reserve', {
    requestId: 'request-2', taskId: 'task-2', stage: 'review', observedHead: HEAD, expiresAt: 100,
  })));
  const expire = parseDispatchAction(rawAction(expiring, 'expire', { requestId: 'request-2' }));
  assert.equal(expire.kind, 'expire');
  if (expire.kind !== 'expire') assert.fail();
  assert.equal(expire.now, 0);
  expiring = advanceDispatch(expiring, withClock(expire, 100));
  assert.equal(expiring.requests[0]?.status, 'released');
});

test('accepts flat receipts with punctuation, escapes, and Unicode', () => {
  const state = initialDispatch('repo', 'worker-a');
  for (const receipt of ['x:y', 'x"y', 'x\\y', '識別子', 'café', '🧑🏽‍💻']) {
    const parsed = parseDispatchAction(rawAction(state, 'confirm', { requestId: 'request-1', receipt }));
    assert.equal(parsed.kind, 'confirm');
    if (parsed.kind !== 'confirm') assert.fail();
    assert.equal(parsed.receipt, receipt);
  }
  for (const raw of [
    '{"kind":"confirm","repo":"repo","owner":"worker-a","generation":1,"requestId":"request-1","receipt":"caf\\u00e9"}',
    '{"kind":"complete","repo":"repo","owner":"worker-a","generation":1,"requestId":"request-1","receipt":"\\ud83e\\uddd1\\ud83c\\udffd\\u200d\\ud83d\\udcbb"}',
  ]) {
    const parsed = parseDispatchAction(raw);
    assert.ok(parsed.kind === 'confirm' || parsed.kind === 'complete');
    assert.equal(parsed.receipt, parsed.kind === 'confirm' ? 'café' : '🧑🏽‍💻');
  }
});

test('rejects receipts without a visible printable identifier on both routes', () => {
  const state = initialDispatch('repo', 'worker-a');
  const rejectedReceipts = [
    '\u200b',
    '\ud800',
    `visible${'\ud800'}`,
    '\u2028',
    '\u200d',
    '\u2800',
    ' \u0301 ',
  ];
  for (const kind of ['confirm', 'complete'] as const) {
    for (const receipt of rejectedReceipts) {
      const raw = rawAction(state, kind, { requestId: 'request-1', receipt });
      assert.throws(() => parseDispatchAction(raw), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'Invalid dispatch transition');
        assert.equal(error.message.includes(receipt), false);
        return true;
      });
    }
  }
  for (const kind of ['confirm', 'complete'] as const) {
    assert.throws(() => parseDispatchAction(
      `{"kind":"${kind}","repo":"repo","owner":"worker-a","generation":1,"requestId":"request-1","receipt":"visible\\u0000"}`,
    ), Error);
  }
});

test('rejects malformed, ambiguous, nested, and caller-clock input without echoing it', () => {
  const state = initialDispatch('repo', 'worker-a');
  const valid = rawAction(state, 'uncertain', { requestId: 'request-1' });
  const rejected = [
    '', '[]', 'null', '{"kind":"uncertain","repo":"repo","owner":"worker-a","generation":1,"requestId":"request-1","requestId":"request-1"}',
    '{"kind":"uncertain","repo":"repo","owner":"worker-a","generation":1,"requestId":"request-1","\\u0072equestId":"request-1"}',
    valid.replace('"requestId":"request-1"', '"requestId":{"nested":true}'),
    valid.replace('"requestId"', '"__proto__"'),
    rawAction(state, 'uncertain', { requestId: 'request-1', now: 0 }),
    rawAction(state, 'uncertain', { requestId: 'request-1', extra: true }),
    valid.replace('"generation":1', '"generation":1.0000000000000001'),
    valid.replace('"generation":1', '"generation":1e999'),
    valid.replace('"generation":1', '"generation":1.5'),
    valid.replace('"generation":1', '"generation":0'),
    rawAction(state, 'foreign', { requestId: 'request-1' }),
    rawAction(state, 'confirm', { requestId: 'request-1', receipt: '   ' }),
    rawAction(state, 'confirm', { requestId: 'request-1', receipt: 'bad\nreceipt' }),
    rawAction(state, 'issue', { requestId: 'request-1', stage: 'implement' }),
    '{"kind":"uncertain","repo":"repo","owner":"worker-a","generation":1,"requestId":"request-1","requestId":"other"}',
  ];
  for (const raw of rejected) {
    assert.throws(() => parseDispatchAction(raw), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'Invalid dispatch transition');
      return true;
    });
  }
});

test('requires positive safe generations and valid repository context', () => {
  const state = initialDispatch('repo', 'worker-a');
  for (const generation of ['', '0', '-1', '1.5', '9007199254740992', '1.0000000000000001']) {
    const raw = rawAction(state, 'uncertain', { requestId: 'request-1' }).replace('"generation":1', `"generation":${generation}`);
    assert.throws(() => parseDispatchAction(raw), Error);
  }
  assert.throws(() => parseDispatchAction(rawAction({ ...state, repo: ' bad' }, 'uncertain', { requestId: 'request-1' })), Error);
  assert.throws(() => parseDispatchAction(rawAction({ ...state, owner: 'bad\nowner' }, 'uncertain', { requestId: 'request-1' })), Error);
});

test('keeps generation and stale state checks in advanceDispatch', () => {
  const state = initialDispatch('repo', 'worker-a');
  const stale = parseDispatchAction(rawAction(state, 'handoff', { nextOwner: 'worker-b' }));
  const wrongGeneration = parseDispatchAction(rawAction({ ...state, generation: 2 }, 'handoff', { nextOwner: 'worker-b' }));
  assert.throws(() => advanceDispatch(state, wrongGeneration), Error);
  const handedOff = advanceDispatch(state, stale);
  assert.throws(() => advanceDispatch(handedOff, parseDispatchAction(rawAction(state, 'handoff', { nextOwner: 'worker-c' }))), Error);
  assert.throws(() => parseDispatchAction(rawAction({ ...state, generation: Number.MAX_SAFE_INTEGER }, 'handoff', { nextOwner: 'worker-b' })), Error);
  assert.throws(() => parseDispatchAction(rawAction(state, 'handoff', { nextOwner: state.owner })), Error);
});
