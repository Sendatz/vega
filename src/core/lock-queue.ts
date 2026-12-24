import { acquireLock, releaseLock } from './lock.js';
import type { LockHandle } from './lock.js';

const WAIT_LIMIT_MS = 30_000;
const RETRY_MS = 25;
const MAX_ALARM_MS = 1_000;

interface Waiter {
  readonly deadline: number;
  readonly enter: () => void;
  readonly expire: () => void;
}

interface Line {
  readonly waiters: Waiter[];
  alarm: ReturnType<typeof setTimeout> | undefined;
}

const lines = new Map<string, Line>();

function expireWaiters(line: Line): void {
  const now = performance.now();
  while (line.waiters[0] !== undefined && line.waiters[0].deadline <= now) line.waiters.shift()?.expire();
}

function armAlarm(line: Line, sliceMs: number): void {
  const [first] = line.waiters;
  if (first === undefined || line.alarm !== undefined) return;
  const remaining = Math.max(1, Math.ceil(first.deadline - performance.now()));
  line.alarm = setTimeout(() => {
    line.alarm = undefined;
    expireWaiters(line);
    armAlarm(line, Math.min(sliceMs * 2, MAX_ALARM_MS));
  }, Math.min(sliceMs, remaining));
}

function joinLine(key: string, deadline: number, heldMessage: string): Promise<void> {
  const line = lines.get(key);
  if (line === undefined) {
    lines.set(key, { waiters: [], alarm: undefined });
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    line.waiters.push({ deadline, enter: resolve, expire: () => reject(new Error(heldMessage)) });
    armAlarm(line, RETRY_MS);
  });
}

function leaveLine(key: string): void {
  const line = lines.get(key);
  if (line === undefined) return;
  expireWaiters(line);
  const next = line.waiters.shift();
  if (line.waiters.length === 0) {
    clearTimeout(line.alarm);
    line.alarm = undefined;
  }
  if (next === undefined) lines.delete(key);
  else next.enter();
}

async function acquireBefore(deadline: number, lockDir: string, name: string, heldPrefix: string): Promise<LockHandle> {
  for (;;) {
    try {
      return await acquireLock(lockDir, name);
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith(heldPrefix))) throw error;
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining > 0) await new Promise<void>((resolve) => { setTimeout(resolve, Math.min(RETRY_MS, remaining)); });
      if (performance.now() >= deadline) throw error;
    }
  }
}

export async function withQueuedLock<T>(lockDir: string, name: string, use: () => Promise<T>): Promise<T> {
  const key = `${lockDir}\0${name}`;
  const heldPrefix = `Lock ${name} is held by PID `;
  const deadline = performance.now() + WAIT_LIMIT_MS;
  await joinLine(key, deadline, `${heldPrefix}${process.pid}`);
  try {
    const lock = await acquireBefore(deadline, lockDir, name, heldPrefix);
    try {
      return await use();
    } finally {
      await releaseLock(lock);
    }
  } finally {
    leaveLine(key);
  }
}
