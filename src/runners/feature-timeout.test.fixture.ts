import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { chmod, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { VerifyDriverSpec } from '../types.js';
import type { FeatureDriverEvidence } from './feature-driver.js';
import { baselineOf } from './feature-retry.test.fixture.js';
import { virtualClock } from './feature-step-clock.test.fixture.js';

export const holdOpen = `printf 'held\\n'; exec sleep 5`;

function watchHeld(onHeld: (child: ChildProcess) => void): () => void {
  const capture = (message: unknown): void => {
    if (typeof message !== 'object' || message === null || !('process' in message)) return;
    const child = message.process;
    if (!(child instanceof ChildProcess)) return;
    queueMicrotask(() => {
      if (!child.spawnargs.some((arg) => arg.includes(holdOpen))) return;
      let text = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
        if (text.includes('held\n')) onHeld(child);
      });
    });
  };
  subscribe('child_process', capture);
  return () => { unsubscribe('child_process', capture); };
}

async function expireHeld<T>(t: TestContext, timeoutMs: number, run: () => Promise<T>): Promise<T> {
  const realSetTimeout = globalThis.setTimeout;
  const clock = virtualClock(t);
  let release = (): void => undefined;
  const held = new Promise<ChildProcess>((resolve) => { release = watchHeld(resolve); });
  let result: T;
  try {
    const running = run();
    const child = await Promise.race([held, running.then(() => undefined)]);
    if (child !== undefined) clock.advance(timeoutMs);
    result = await running;
    assert.ok(child, 'the exercise ended before it reported that it was holding');
    const { pid } = child;
    assert.ok(pid);
    assert.equal(child.signalCode, 'SIGKILL');
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    await clock.settled();
  } finally {
    release();
    t.mock.reset();
  }
  assert.equal(globalThis.setTimeout, realSetTimeout);
  return result;
}

export function baselineAtLimit(t: TestContext, driver: Partial<VerifyDriverSpec>): ReturnType<typeof baselineOf> {
  const run = () => baselineOf(t, driver);
  return driver.timeoutMs === undefined ? run() : expireHeld(t, driver.timeoutMs, run);
}

export async function writtenObservation(evidence: FeatureDriverEvidence | undefined): Promise<string> {
  assert.ok(evidence?.workdir);
  const dir = join(evidence.workdir, 'evidence');
  assert.deepEqual(await readdir(dir), ['observed.json']);
  return readFile(join(dir, 'observed.json'), 'utf8');
}

export async function restoreRunDirs(cacheRoot: string): Promise<void> {
  for (const item of await readdir(cacheRoot, { withFileTypes: true })) {
    if (item.isDirectory() && item.name.startsWith('feature-driver-')) {
      const parent = join(cacheRoot, item.name);
      await chmod(parent, 0o700);
      assert.equal((await stat(parent)).mode & 0o777, 0o700);
    }
  }
}
