import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { acquireLock, releaseLock } from './lock.js';
import { withQueuedLock } from './lock-queue.js';
import { settle, virtualClock, type AlarmCounts } from './lock-queue.test.fixture.js';

const HELD = /^Error: Lock shared is held by PID \d+$/;

function lockDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'svega-lock-queue-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

test('jobs for one lock run one at a time in arrival order, even after a failure or a late arrival', async (t) => {
  virtualClock(t);
  const directory = lockDirectory(t);
  const first = gate();
  const second = gate();
  const events: string[] = [];
  const run = (id: string, body: () => Promise<void>): Promise<void> => withQueuedLock(directory, 'shared', async () => {
    events.push(`start ${id}`);
    await body().finally(() => events.push(`end ${id}`));
  });
  const jobs = [
    run('a', () => first.opened),
    run('b', () => second.opened.then(() => { throw new Error('b failed'); })),
    run('c', () => Promise.resolve()),
  ];
  const results = Promise.allSettled(jobs);
  first.open();
  await jobs[0];
  const late = run('late', () => Promise.resolve());
  second.open();
  assert.deepEqual((await results).map(({ status }) => status), ['fulfilled', 'rejected', 'fulfilled']);
  await late;
  assert.deepEqual(events, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c', 'start late', 'end late']);
  assert.deepEqual(readdirSync(directory), []);
});

test('the last waiter to enter cancels the alarm before any time passes', async (t) => {
  const clock = virtualClock(t);
  const directory = lockDirectory(t);
  const holder = gate();
  const last = gate();
  const lastEntered = gate();
  const atEntry: AlarmCounts[] = [];
  const run = (body: () => Promise<void>): Promise<void> => withQueuedLock(directory, 'shared', () => {
    atEntry.push(clock.alarms());
    return body();
  });
  const jobs = [
    run(() => holder.opened),
    run(() => Promise.resolve()),
    run(() => { lastEntered.open(); return last.opened; }),
  ];
  holder.open();
  await lastEntered.opened;
  const waiting = { pending: 1, fired: 0, cancelled: 0 };
  const drained = { pending: 0, fired: 0, cancelled: 1 };
  assert.deepEqual(atEntry, [waiting, waiting, drained]);
  await clock.advance(30_000);
  assert.deepEqual(clock.alarms(), drained);
  last.open();
  await Promise.all(jobs);
});

test('timer requests do not grow with the number of waiting jobs', async (t) => {
  const clock = virtualClock(t);
  const directory = lockDirectory(t);
  const requestsFor = async (waiters: number): Promise<number> => {
    const holder = gate();
    const before = clock.delays.length;
    const jobs = [() => holder.opened, ...Array.from({ length: waiters }, () => () => Promise.resolve())]
      .map((use) => withQueuedLock(directory, 'shared', use));
    await clock.advance(250);
    holder.open();
    await Promise.all(jobs);
    return clock.delays.length - before;
  };
  assert.equal(await requestsFor(8), await requestsFor(1));
});

test('a job gives up after 30 seconds behind a stalled holder without admitting the next one early', async (t) => {
  const clock = virtualClock(t);
  const directory = lockDirectory(t);
  const holder = gate();
  const holding = withQueuedLock(directory, 'shared', () => holder.opened);
  let expiredEntered = false;
  let failure: unknown;
  const expired = withQueuedLock(directory, 'shared', async () => { expiredEntered = true; })
    .catch((error: unknown) => { failure = error; });
  await clock.advance(20_000);
  let laterEntered = false;
  const later = withQueuedLock(directory, 'shared', async () => { laterEntered = true; });
  await clock.advance(9_975);
  assert.equal(failure, undefined);
  await clock.advance(25);
  assert.match(String(failure), HELD);
  assert.equal(laterEntered, false);
  const stalled = clock.alarms();
  assert.ok(stalled.fired > 0);
  assert.deepEqual(stalled, { pending: 1, fired: stalled.fired, cancelled: 0 });
  holder.open();
  await Promise.all([holding, expired, later]);
  assert.deepEqual([expiredEntered, laterEntered], [false, true]);
  assert.deepEqual(clock.alarms(), { pending: 0, fired: stalled.fired, cancelled: 1 });
});

test('a release that beats the alarm does not admit an expired job', async (t) => {
  const clock = virtualClock(t);
  const directory = lockDirectory(t);
  const holder = gate();
  const holding = withQueuedLock(directory, 'shared', () => holder.opened);
  const entered: string[] = [];
  const expired = ['b', 'c'].map((id) => assert.rejects(withQueuedLock(directory, 'shared', async () => { entered.push(id); }), HELD));
  clock.jump(20_000);
  const later = withQueuedLock(directory, 'shared', async () => { entered.push('later'); });
  clock.jump(10_000);
  holder.open();
  await Promise.all([holding, later, ...expired]);
  assert.deepEqual(entered, ['later']);
  assert.deepEqual(readdirSync(directory), []);
});

test('retries against another owner stop at the deadline even when the lock is free by then', async (t) => {
  const clock = virtualClock(t);
  const directory = lockDirectory(t);
  const owner = await acquireLock(directory, 'shared');
  let entered = false;
  const expired = assert.rejects(withQueuedLock(directory, 'shared', async () => { entered = true; }), HELD);
  await settle();
  clock.jump(29_990);
  t.mock.timers.tick(25);
  await settle();
  assert.equal(clock.delays.at(-1), 10);
  await releaseLock(owner);
  clock.jump(10);
  t.mock.timers.tick(10);
  await expired;
  assert.equal(entered, false);
  assert.equal(await withQueuedLock(directory, 'shared', () => Promise.resolve('next')), 'next');
});

test('a lock that cannot be read fails its job and leaves the line usable', async (t) => {
  virtualClock(t);
  const directory = lockDirectory(t);
  mkdirSync(join(directory, 'shared.lock'));
  writeFileSync(join(directory, 'shared.lock', 'unknown'), '');
  await assert.rejects(withQueuedLock(directory, 'shared', () => Promise.resolve()), /Invalid lock owner/);
  rmSync(join(directory, 'shared.lock'), { recursive: true });
  assert.equal(await withQueuedLock(directory, 'shared', () => Promise.resolve('next')), 'next');
});

test('a blocked lock does not delay a different lock', async (t) => {
  virtualClock(t);
  const directory = lockDirectory(t);
  const holder = gate();
  const holding = withQueuedLock(directory, 'left', () => holder.opened);
  assert.equal(await withQueuedLock(directory, 'right', () => Promise.resolve('done')), 'done');
  holder.open();
  await holding;
});
