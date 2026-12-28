import assert from 'node:assert/strict';
import test from 'node:test';
import { runDrained, settleAll } from './test-budget-node.js';

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
}

function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

type Outcome = { readonly kind: 'resolved' } | { readonly kind: 'rejected'; readonly reason: unknown };

function recordOutcome(operation: Promise<void>): Outcome[] {
  const outcomes: Outcome[] = [];
  void operation.then(
    () => outcomes.push({ kind: 'resolved' }),
    (reason: unknown) => outcomes.push({ kind: 'rejected', reason }),
  );
  return outcomes;
}

test('schedule keeps start order, item indexes and the concurrency limit', async () => {
  const first = deferred();
  const second = deferred();
  const third = deferred();
  const gates = new Map([[2, first], [0, second], [1, third]]);
  const started: number[] = [];
  const results: string[] = [];
  const outcomes = recordOutcome(runDrained([2, 0, 1], 2, async (item) => {
    started.push(item);
    await gates.get(item)?.promise;
    results[item] = `unit-${item}`;
  }));

  await flush();
  assert.deepEqual(started, [2, 0]);
  second.resolve();
  await flush();
  assert.deepEqual(started, [2, 0, 1]);
  third.resolve();
  await flush();
  assert.deepEqual(outcomes, []);
  first.resolve();
  await flush();
  assert.deepEqual(outcomes, [{ kind: 'resolved' }]);
  assert.deepEqual(results, ['unit-0', 'unit-1', 'unit-2']);
});

test('schedule drains active work and reports the first failure', async () => {
  const active = deferred();
  const failing = deferred();
  const original = new Error('setup failed');
  const started: number[] = [];
  const outcomes = recordOutcome(runDrained([0, 1, 2], 2, async (item) => {
    started.push(item);
    await (item === 0 ? active : failing).promise;
  }));

  failing.reject(original);
  await flush();
  assert.deepEqual(outcomes, []);
  active.reject(new Error('later failure'));
  await flush();
  assert.equal(outcomes.length, 1);
  const outcome = outcomes[0];
  assert.ok(outcome?.kind === 'rejected');
  assert.equal(outcome.reason, original);
  assert.deepEqual(started, [0, 1]);
});

test('schedule stops launches while a failed setup still has a pending write', async () => {
  const failedWrite = deferred();
  const pendingWrite = deferred();
  const otherSetup = deferred();
  const runningUnit = deferred();
  const original = new Error('first write failed');
  const started: number[] = [];
  const launched: number[] = [];
  const outcomes = recordOutcome(runDrained([0, 1, 2, 3], 3, async (item, gate) => {
    started.push(item);
    if (item === 0) await settleAll([failedWrite.promise, pendingWrite.promise], gate);
    if (item === 1) await settleAll([otherSetup.promise], gate);
    launched.push(item);
    if (item === 2) await runningUnit.promise;
  }));

  await flush();
  assert.deepEqual(launched, [2]);
  failedWrite.reject(original);
  await flush();
  runningUnit.resolve();
  otherSetup.resolve();
  await flush();
  assert.deepEqual(started, [0, 1, 2]);
  assert.deepEqual(launched, [2]);
  assert.deepEqual(outcomes, []);
  pendingWrite.reject(new Error('second write failed'));
  await flush();
  const outcome = outcomes[0];
  assert.ok(outcome?.kind === 'rejected');
  assert.equal(outcome.reason, original);
});

test('paired writes settle before the first write failure is reported', async () => {
  const failedWrite = deferred();
  const pendingWrite = deferred();
  const original = new Error('preload write failed');
  const outcomes = recordOutcome(settleAll([pendingWrite.promise, failedWrite.promise]));

  failedWrite.reject(original);
  await flush();
  assert.deepEqual(outcomes, []);
  pendingWrite.resolve();
  await flush();
  const outcome = outcomes[0];
  assert.ok(outcome?.kind === 'rejected');
  assert.equal(outcome.reason, original);
});

test('schedule preserves falsy failure reasons and stops new work', async () => {
  for (const reason of [undefined, null, false, 0, '']) {
    const failing = deferred();
    const started: number[] = [];
    const outcomes = recordOutcome(runDrained([0, 1], 1, async (item) => {
      started.push(item);
      await failing.promise;
    }));
    failing.reject(reason);
    await flush();
    assert.deepEqual(outcomes, [{ kind: 'rejected', reason }]);
    assert.deepEqual(started, [0]);
  }
});
