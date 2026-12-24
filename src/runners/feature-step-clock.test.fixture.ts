import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { Readable } from 'node:stream';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { startStep, type RunningStep } from './feature-step.js';

export const BOUND = { timeout: 5_000 };

const KEEP_ALIVE = `new (require('node:worker_threads').MessageChannel)().port1.on('message', () => {});`;

export const SERVICE = `process.stdout.write('ready\\n'); ${KEEP_ALIVE}`;

export const HELD_PIPES = `
  const { spawn } = require('node:child_process');
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: 'inherit' });
  process.stdout.write(holder.pid + '\\n');
  ${KEEP_ALIVE}
`;

export function virtualClock(t: TestContext) {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const pending = new Set<NodeJS.Timeout>();
  t.mock.method(globalThis, 'setTimeout', (run: () => void, ms: number) => {
    const token: NodeJS.Timeout = schedule(() => {
      pending.delete(token);
      run();
    }, ms);
    pending.add(token);
    return token;
  });
  t.mock.method(globalThis, 'clearTimeout', (token?: NodeJS.Timeout) => {
    if (token !== undefined) pending.delete(token);
    cancel(token);
  });
  t.after(() => { assert.equal(pending.size, 0, 'step timers left unreleased'); });
  return {
    pass: (ms: number): void => { now += ms; },
    advance: (ms: number): void => {
      now += ms;
      t.mock.timers.tick(ms);
    },
  };
}

export function handles(): string[] {
  return process.getActiveResourcesInfo().filter((name) => /Process|Pipe|Timeout/.test(name)).sort();
}

export async function settled(before: string[]): Promise<void> {
  await setImmediate();
  await setImmediate();
  assert.deepEqual(handles(), before);
}

function firstLine(child: ChildProcess, stdout: Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const closed = (): void => { reject(new Error('service closed before it was ready')); };
    const read = (chunk: Buffer): void => {
      text += chunk.toString('utf8');
      const end = text.indexOf('\n');
      if (end === -1) return;
      stdout.off('data', read);
      child.off('close', closed);
      resolve(text.slice(0, end));
    };
    stdout.on('data', read);
    child.once('close', closed);
  });
}

export async function startService(t: TestContext, command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  const spawned: ChildProcess[] = [];
  const capture = (message: unknown): void => {
    if (typeof message !== 'object' || message === null || !('process' in message)) return;
    if (message.process instanceof ChildProcess) spawned.push(message.process);
  };
  let running: RunningStep;
  subscribe('child_process', capture);
  try {
    running = startStep(command, cwd, env, timeoutMs);
  } finally {
    unsubscribe('child_process', capture);
  }
  t.after(() => { void running.stop(); });
  const [child] = spawned;
  assert.ok(child?.stdout);
  const ready = await firstLine(child, child.stdout);
  return { running, child, ready };
}
