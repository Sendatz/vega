import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireEconomicsLock, appendModelRunSample, readModelRunSamples } from './economics-store.js';
import { acquireLock, releaseLock, waitForInProcessLockContention } from './lock.js';
import type { ModelRunSample } from './routing-economics.js';

const NAME = 'samples.jsonl';

function storeDirectory(context: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'svega-economics-contention-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function sample(runId: string): ModelRunSample {
  return { runId, targetId: 'target-a', passed: true, timestamp: '2026-12-25T00:00:00.000Z' };
}

function failure(path: string, code = 'EPERM', syscall = 'scandir'): Error {
  return Object.assign(new Error(`${code}: operation not permitted, ${syscall} '${path}'`), { code, syscall, path });
}

function denyAcquire(
  error: unknown, denials: number, platform: NodeJS.Platform = 'win32', onSleep: (count: number) => void = () => {},
) {
  const sleeps: number[] = [];
  let attempts = 0;
  let clock = 0;
  return {
    sleeps,
    attempts: () => attempts,
    clock: () => clock,
    options: {
      platform,
      now: () => clock,
      async sleep(ms: number) {
        sleeps.push(ms);
        clock += ms;
        onSleep(sleeps.length);
      },
      async acquire(lockDir: string, name: string) {
        attempts += 1;
        if (attempts > 1000) throw new Error('acquireEconomicsLock retried without a bound');
        if (attempts <= denials) throw error;
        return acquireLock(lockDir, name);
      },
    },
  };
}

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`a pending append survives ${code} on the lock listing and is written once after release`, async (context) => {
    const directory = storeDirectory(context);
    const file = join(directory, NAME);
    const lockPath = `${file}.lock`;
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, `${process.pid}-${randomUUID()}.pid`), '');
    const writer = denyAcquire(failure(lockPath, code), 2, 'win32', (count) => {
      assert.equal(existsSync(file), false);
      if (count < 3) return;
      appendFileSync(file, `${JSON.stringify(sample('run-a'))}\n`);
      rmSync(lockPath, { recursive: true });
    });

    await appendModelRunSample(file, sample('run-b'), writer.options);

    assert.deepEqual(await readModelRunSamples(file), [sample('run-a'), sample('run-b')]);
    assert.equal(writer.attempts(), 4);
    assert.equal(writer.sleeps.length, 3);
    assert.deepEqual(readdirSync(directory), [NAME]);
  });

  test(`a persistent ${code} on the lock listing surfaces unchanged at the existing deadline`, async (context) => {
    const directory = storeDirectory(context);
    const file = join(directory, NAME);
    const denied = failure(`${file}.lock`, code);
    const writer = denyAcquire(denied, Infinity);

    await assert.rejects(appendModelRunSample(file, sample('run-b'), writer.options), (error) => error === denied);

    assert.equal(writer.clock(), 5000);
    assert.equal(writer.attempts(), writer.sleeps.length + 1);
    assert.equal(writer.sleeps.every((ms) => ms > 0 && ms < 40), true);
    assert.deepEqual(readdirSync(directory), []);
  });
}

test('a denied listing waits for an in-process holder without sleeping', async (context) => {
  const directory = storeDirectory(context);
  const file = join(directory, NAME);
  const held = await acquireLock(directory, NAME);
  const writer = denyAcquire(failure(held.path), 1);

  const pending = appendModelRunSample(file, sample('run-b'), writer.options);
  await Promise.race([waitForInProcessLockContention(directory, NAME), pending]);
  assert.equal(existsSync(file), false);
  await releaseLock(held);
  await pending;

  assert.deepEqual(await readModelRunSamples(file), [sample('run-b')]);
  assert.equal(writer.attempts(), 2);
  assert.deepEqual(writer.sleeps, []);
  assert.deepEqual(readdirSync(directory), [NAME]);
});

test('a relative store path matches the absolute lock path reported by the listing', async (context) => {
  const directory = storeDirectory(context);
  const file = join(directory, NAME);
  const writer = denyAcquire(failure(`${file}.lock`), 1);

  await releaseLock(await acquireEconomicsLock(relative(process.cwd(), file), writer.options));

  assert.equal(writer.attempts(), 2);
  assert.equal(writer.sleeps.length, 1);
  assert.deepEqual(readdirSync(directory), []);
});

const unrelated: readonly (readonly [string, (lockPath: string) => unknown, NodeJS.Platform?])[] = [
  ['a listing of the temporary lock directory', (path) => failure(join(path, '..', '.svega-lock-abc123'))],
  ['a listing of another store lock', (path) => failure(join(path, '..', 'other.jsonl.lock'))],
  ['a listing of a path that extends the lock name', (path) => failure(`${path}.old`)],
  ['a listing of the parent directory', (path) => failure(join(path, '..'))],
  ['removal of the lock directory', (path) => failure(path, 'EPERM', 'rmdir')],
  ['inspection of the lock directory', (path) => failure(path, 'EACCES', 'stat')],
  ['an I/O error listing the lock', (path) => failure(path, 'EIO')],
  ['a lock path that is not a directory', (path) => failure(path, 'ENOTDIR')],
  ['a permission error without a path', () => Object.assign(new Error('EPERM'), { code: 'EPERM', syscall: 'scandir' })],
  ['a thrown value that is not an Error', (path) => ({ code: 'EPERM', syscall: 'scandir', path })],
  ['a denied lock listing on Linux', (path) => failure(path), 'linux'],
  ['a denied lock listing on macOS', (path) => failure(path), 'darwin'],
];

for (const [title, create, platform] of unrelated) {
  test(`economics append surfaces ${title} without retrying`, async (context) => {
    const directory = storeDirectory(context);
    const file = join(directory, NAME);
    const thrown = create(`${file}.lock`);
    const writer = denyAcquire(thrown, Infinity, platform);

    await assert.rejects(appendModelRunSample(file, sample('run-b'), writer.options), (error) => error === thrown);

    assert.equal(writer.attempts(), 1);
    assert.deepEqual(writer.sleeps, []);
    assert.deepEqual(readdirSync(directory), []);
  });
}
