import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireLock, releaseLock } from './lock.js';

function lockDirectory(context: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'svega-lock-race-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function failure(code: string): Error {
  return Object.assign(new Error(`${code}: operation not permitted`), { code });
}

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`acquireLock retries ${code} when the previous lock directory just disappeared`, async (context) => {
    const locks = lockDirectory(context);
    let attempts = 0;
    const held = await acquireLock(locks, 'job', {
      renameDir(from, to) {
        attempts += 1;
        if (attempts <= 3) throw failure(code);
        renameSync(from, to);
      },
    });
    assert.equal(attempts, 4);
    assert.deepEqual(readdirSync(held.path), [held.ownerFile]);
    await releaseLock(held);
    assert.deepEqual(readdirSync(locks), []);
  });

  test(`acquireLock rethrows a persistent ${code} after bounded retries`, async (context) => {
    const locks = lockDirectory(context);
    const denied = failure(code);
    let attempts = 0;
    await assert.rejects(acquireLock(locks, 'job', {
      renameDir() {
        attempts += 1;
        if (attempts > 64) throw new Error('acquireLock retried without a bound');
        throw denied;
      },
    }), (error) => error === denied);
    assert.equal(attempts, 17);
    assert.deepEqual(readdirSync(locks), []);
  });

  test(`releaseLock on Windows leaves a reclaimable lock when rmdir keeps failing with ${code}`, async (context) => {
    const locks = lockDirectory(context);
    const held = await acquireLock(locks, 'job');
    await releaseLock(held, { platform: 'win32', removeDir() { throw failure(code); } });
    assert.equal(existsSync(join(held.path, held.ownerFile)), false);
    await releaseLock(await acquireLock(locks, 'job'));
    assert.deepEqual(readdirSync(locks), []);
  });
}

test('releaseLock outside Windows still reports a persistent rmdir permission error', async (context) => {
  const locks = lockDirectory(context);
  const held = await acquireLock(locks, 'job');
  const denied = failure('EACCES');
  await assert.rejects(releaseLock(held, { platform: 'linux', removeDir() { throw denied; } }), (error) => error === denied);
});

test('acquireLock never retries past a live owner', async (context) => {
  const locks = lockDirectory(context);
  const held = await acquireLock(locks, 'job');
  let attempts = 0;
  await assert.rejects(acquireLock(locks, 'job', {
    renameDir() { attempts += 1; throw failure('EPERM'); },
  }), { message: `Lock job is held by PID ${process.pid}` });
  assert.equal(attempts, 1);
  await releaseLock(held);
});
