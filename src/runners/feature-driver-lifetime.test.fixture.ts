import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as realDelay } from 'node:timers/promises';

const FIRST_POLL_MS = 5;
const LAST_POLL_MS = 5_120;
const EARLY_KILL_GRACE_MS = 20;

export function signal(pid: number, value: 0 | 'SIGKILL'): boolean {
  try {
    return process.kill(pid, value);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

export interface ProcessView {
  readonly platform: NodeJS.Platform;
  readonly exists: (pid: number) => boolean;
  readonly readStat: (pid: number) => string;
}

const currentView: ProcessView = {
  platform: process.platform,
  exists: (pid) => signal(pid, 0),
  readStat: (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8'),
};

const LINUX_STAT = /^(\d+) \(.*\) ([A-Za-z])(?: -?\d+){16} (\d+)(?: -?\d+){32,}\n$/s;

function isZombie(pid: number, stat: string): boolean {
  const [, owner, state, threads] = LINUX_STAT.exec(stat) ?? [];
  assert.equal(owner, String(pid), `unusable process state for ${pid}`);
  return state === 'Z' && Number(threads) <= 1;
}

export function isAlive(pid: number, view: ProcessView = currentView): boolean {
  if (!view.exists(pid)) return false;
  if (view.platform !== 'linux') return true;
  let stat: string;
  try {
    stat = view.readStat(pid);
  } catch (error) {
    if (!view.exists(pid)) return false;
    throw error;
  }
  return !isZombie(pid, stat);
}

export async function readPid(dir: string, role: string): Promise<number | undefined> {
  try {
    const pid = Number(await readFile(join(dir, role + '.pid'), 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid);
    return pid;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function livePid(path: string): Promise<number | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!/^\d+\n$/.test(text)) return undefined;
  const pid = Number(text);
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid, 'unsafe pid');
  return isAlive(pid) ? pid : undefined;
}

async function eventually(check: () => boolean | Promise<boolean>): Promise<boolean> {
  for (let wait = FIRST_POLL_MS; wait <= LAST_POLL_MS; wait *= 2) {
    if (await check()) return true;
    await realDelay(wait);
  }
  return check();
}

export async function expireWhenReady<T>(
  t: TestContext, run: () => Promise<T>, pidDir: string, roles: readonly string[], limitMs: number,
): Promise<T> {
  const { timers } = t.mock;
  const progress = { settled: false };
  const settle = (): void => { progress.settled = true; };
  const allLive = async (): Promise<boolean> => {
    const pids = await Promise.all(roles.map((role) => livePid(join(pidDir, `${role}.pid`))));
    return !pids.includes(undefined) && new Set(pids).size === roles.length;
  };
  timers.enable({ apis: ['setTimeout'] });
  const running = run();
  void running.then(settle, settle);
  try {
    const ready = await eventually(async () => progress.settled || await allLive());
    if (progress.settled) {
      await running;
      assert.fail('the run ended before its limit');
    }
    assert.ok(ready, `no distinct live pids for ${roles.join(', ')}`);
    timers.tick(limitMs - 1);
    await realDelay(EARLY_KILL_GRACE_MS);
    assert.ok(!progress.settled && await allLive(), `stopped before ${limitMs}ms`);
    timers.tick(1);
    assert.ok(await eventually(() => progress.settled), `still running after ${limitMs}ms`);
  } finally {
    timers.runAll();
    timers.reset();
    await eventually(() => progress.settled);
  }
  return running;
}
