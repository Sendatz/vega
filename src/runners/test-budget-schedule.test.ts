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

function rejection(operation: Promise<void>): Promise<{ readonly reason: unknown }> {
  return operation.then(
    () => assert.fail('expected a rejection'),
    (reason: unknown) => ({ reason }),
  );
}

function trackSettled(operation: Promise<void>): { done: boolean } {
  const state = { done: false };
  const mark = (): void => {
    state.done = true;
  };
  void operation.then(mark, mark);
  return state;
}

function controlledUnit(): { readonly began: Deferred; readonly release: Deferred; readonly finished: Deferred } {
  return { began: deferred(), release: deferred(), finished: deferred() };
}

test('schedule keeps start order, item indexes and the concurrency limit', async () => {
  const zero = controlledUnit();
  const one = controlledUnit();
  const two = controlledUnit();
  const units = new Map([[0, zero], [1, one], [2, two]]);
  const started: number[] = [];
  const finished: number[] = [];
  const results: string[] = [];
  let active = 0;
  let peak = 0;
  const operation = runDrained([2, 0, 1], 2, async (item) => async () => {
    const unit = units.get(item);
    started.push(item);
    active += 1;
    peak = Math.max(peak, active);
    unit?.began.resolve();
    await unit?.release.promise;
    active -= 1;
    results[item] = `unit-${item}`;
    finished.push(item);
    unit?.finished.resolve();
  });

  await Promise.all([two.began.promise, zero.began.promise]);
  assert.deepEqual(started, [2, 0]);
  zero.release.resolve();
  await one.began.promise;
  one.release.resolve();
  await one.finished.promise;
  two.release.resolve();
  await operation;
  assert.deepEqual(started, [2, 0, 1]);
  assert.deepEqual(finished, [0, 1, 2]);
  assert.equal(peak, 2);
  assert.deepEqual(results, ['unit-0', 'unit-1', 'unit-2']);
});

test('schedule drains active work and reports the first failure', async () => {
  const active = deferred();
  const failing = deferred();
  const original = new Error('setup failed');
  const started: number[] = [];
  const operation = runDrained([0, 1, 2], 2, async (item) => async () => {
    started.push(item);
    await (item === 0 ? active : failing).promise;
  });
  const settled = trackSettled(operation);
  const failureWithoutActiveWork = runDrained([0], 1, async () => async () => {
    await failing.promise;
  });

  failing.reject(original);
  assert.equal((await rejection(failureWithoutActiveWork)).reason, original);
  assert.equal(settled.done, false);
  active.reject(new Error('later failure'));
  assert.equal((await rejection(operation)).reason, original);
  assert.deepEqual(started, [0, 1]);
});

test('schedule stops launches while a failed setup still has a pending write', async () => {
  const failedWrite = deferred();
  const pendingWrite = deferred();
  const otherSetup = deferred();
  const unitBegan = deferred();
  const runningUnit = deferred();
  const original = new Error('first write failed');
  const started: number[] = [];
  const launched: number[] = [];
  const operation = runDrained([0, 1, 2, 3], 3, async (item, gate) => {
    started.push(item);
    if (item === 0) await settleAll([failedWrite.promise, pendingWrite.promise], gate);
    if (item === 1) await settleAll([otherSetup.promise], gate);
    return async () => {
      launched.push(item);
      if (item !== 2) return;
      unitBegan.resolve();
      await runningUnit.promise;
    };
  });
  const settled = trackSettled(operation);
  const unaffectedRun = runDrained([0], 1, async (_item, gate) => {
    await settleAll([otherSetup.promise], gate);
    return () => runningUnit.promise;
  });

  await unitBegan.promise;
  assert.deepEqual(launched, [2]);
  failedWrite.reject(original);
  await rejection(failedWrite.promise);
  runningUnit.resolve();
  otherSetup.resolve();
  await unaffectedRun;
  assert.equal(settled.done, false);
  pendingWrite.reject(new Error('second write failed'));
  assert.equal((await rejection(operation)).reason, original);
  assert.deepEqual(started, [0, 1, 2]);
  assert.deepEqual(launched, [2]);
});

test('schedule rechecks for a failure between a finished setup and its launch', async () => {
  const failedWrite = deferred();
  const original = new Error('other setup failed');
  const prepared: number[] = [];
  const launched: number[] = [];
  const operation = runDrained([0, 1], 2, async (item, gate) => {
    if (item === 1) {
      await settleAll([failedWrite.promise], gate);
    } else {
      await settleAll([Promise.resolve()], gate);
      failedWrite.reject(original);
      await rejection(failedWrite.promise);
    }
    prepared.push(item);
    return async () => {
      launched.push(item);
    };
  });

  assert.equal((await rejection(operation)).reason, original);
  assert.deepEqual(prepared, [0]);
  assert.deepEqual(launched, []);
});

test('paired writes settle before the first write failure is reported', async () => {
  const failedWrite = deferred();
  const pendingWrite = deferred();
  const original = new Error('preload write failed');
  const operation = settleAll([pendingWrite.promise, failedWrite.promise]);
  const settled = trackSettled(operation);
  const failureWithoutPendingWrite = settleAll([failedWrite.promise]);

  failedWrite.reject(original);
  assert.equal((await rejection(failureWithoutPendingWrite)).reason, original);
  assert.equal(settled.done, false);
  pendingWrite.resolve();
  assert.equal((await rejection(operation)).reason, original);
});

test('schedule preserves falsy failure reasons and stops new work', async () => {
  for (const reason of [undefined, null, false, 0, '']) {
    const failing = deferred();
    const started: number[] = [];
    const operation = runDrained([0, 1], 1, async (item) => async () => {
      started.push(item);
      await failing.promise;
    });
    failing.reject(reason);
    assert.equal((await rejection(operation)).reason, reason);
    assert.deepEqual(started, [0]);
  }
});
