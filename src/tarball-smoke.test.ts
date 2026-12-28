import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

interface SmokeResult {
  readonly status: number;
  readonly failure?: string;
}

interface SmokeHost {
  readonly spawn: (args: readonly string[]) => EventEmitter & { readonly pid: number | undefined; unref(): void };
  readonly after: (ms: number, run: () => void) => () => void;
  readonly killTree: (child: unknown) => void;
  readonly onInterrupt: (run: (signal: NodeJS.Signals) => void) => () => void;
}

interface Leader {
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly kill: (signal: NodeJS.Signals) => boolean;
}

interface SmokeSystem {
  readonly platform: NodeJS.Platform;
  readonly systemRoot: string | undefined;
  readonly kill: (pid: number, signal: NodeJS.Signals) => void;
  readonly run: (file: string, args: readonly string[], options: unknown) => void;
}

const { killSmokeTree, superviseSmoke }: {
  killSmokeTree: (leader: Leader, system: SmokeSystem) => void;
  superviseSmoke: (args: readonly string[], host: SmokeHost) => Promise<SmokeResult>;
} = await import(new URL('../scripts/smoke-process.mjs', import.meta.url).href);

const timedOut = { status: 1, failure: 'Timed out after 180 seconds' };

function fakeSmoke(pid: number | undefined) {
  const calls: string[] = [];
  const timers = new Map<number, () => void>();
  const signals = new EventEmitter();
  const worker = Object.assign(new EventEmitter(), { pid, unref: () => { calls.push('unref'); } });
  const host: SmokeHost = {
    spawn: (args) => {
      calls.push(`spawn ${args.join(' ')}`);
      return worker;
    },
    after: (ms, run) => {
      calls.push(`after ${ms}`);
      timers.set(ms, run);
      return () => { calls.push(`cancel ${ms}`); };
    },
    killTree: (child) => {
      assert.equal(child, worker);
      calls.push('kill');
    },
    onInterrupt: (run) => {
      signals.on('interrupt', run);
      return () => { signals.off('interrupt', run); };
    },
  };
  const elapse = (ms: number): void => {
    const run = timers.get(ms);
    assert.ok(run, `no timer for ${ms}ms`);
    run();
  };
  return { calls, elapse, host, signals, worker };
}

test('a worker that finishes in time passes and cancels the deadline once', async () => {
  const { calls, host, signals, worker } = fakeSmoke(41);
  const done = superviseSmoke(['worker', 'temp'], host);
  assert.deepEqual(calls, ['after 180000', 'spawn worker temp']);
  worker.emit('exit', 0, null);
  assert.deepEqual(await done, { status: 0 });
  assert.deepEqual(calls, ['after 180000', 'spawn worker temp', 'cancel 180000', 'unref']);
  assert.equal(signals.listenerCount('interrupt'), 0);
});

test('a stuck worker is killed at the deadline and its late success is rejected', async () => {
  const { calls, elapse, host, worker } = fakeSmoke(41);
  const done = superviseSmoke(['worker'], host);
  elapse(180_000);
  worker.emit('exit', 0, null);
  assert.deepEqual(await done, timedOut);
  assert.deepEqual(calls, [
    'after 180000', 'spawn worker', 'kill', 'after 5000', 'cancel 180000', 'cancel 5000', 'unref',
  ]);
});

test('termination is bounded when the killed worker never reports its exit', async () => {
  const { calls, elapse, host, signals, worker } = fakeSmoke(41);
  const done = superviseSmoke(['worker'], host);
  elapse(180_000);
  elapse(5_000);
  assert.deepEqual(await done, timedOut);
  assert.equal(signals.listenerCount('interrupt'), 0);
  const settled = [...calls];
  worker.emit('error', new Error('late failure'));
  assert.deepEqual(calls, settled);
  assert.equal(calls.filter((call) => call === 'kill').length, 1);
  assert.equal(calls.filter((call) => call === 'unref').length, 1);
});

for (const [code, signal, failure] of [
  [7, null, 'Smoke worker exited with code 7'],
  [null, 'SIGSEGV', 'Smoke worker ended by SIGSEGV'],
] as const) {
  test(`a failed worker stops its remaining processes: ${failure}`, async () => {
    const { calls, host, worker } = fakeSmoke(41);
    const done = superviseSmoke(['worker'], host);
    worker.emit('exit', code, signal);
    assert.deepEqual(await done, { status: 1, failure });
    assert.deepEqual(calls, ['after 180000', 'spawn worker', 'kill', 'cancel 180000', 'unref']);
  });
}

test('a worker that reports a launch error fails without signalling any process', async () => {
  const { calls, host, worker } = fakeSmoke(undefined);
  const done = superviseSmoke(['worker'], host);
  worker.emit('error', new Error('ENOENT'));
  assert.deepEqual(await done, { status: 1, failure: 'Smoke worker could not start: Error: ENOENT' });
  assert.deepEqual(calls, ['after 180000', 'spawn worker', 'cancel 180000', 'unref']);
});

test('a launch that throws fails and cancels the deadline', async () => {
  const { calls, host, signals } = fakeSmoke(undefined);
  const spawn = () => { throw new Error('denied'); };
  assert.deepEqual(await superviseSmoke(['worker'], { ...host, spawn }), {
    status: 1, failure: 'Smoke worker could not start: Error: denied',
  });
  assert.deepEqual(calls, ['after 180000', 'cancel 180000']);
  assert.equal(signals.listenerCount('interrupt'), 0);
});

for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
  test(`${signal} kills the worker once and keeps the first failure`, async () => {
    const { calls, elapse, host, signals, worker } = fakeSmoke(41);
    const done = superviseSmoke(['worker'], host);
    signals.emit('interrupt', signal);
    signals.emit('interrupt', signal);
    elapse(180_000);
    worker.emit('exit', null, 'SIGKILL');
    assert.deepEqual(await done, { status, failure: `Interrupted by ${signal}` });
    assert.equal(calls.filter((call) => call === 'kill').length, 1);
    assert.equal(calls.filter((call) => call === 'cancel 180000').length, 1);
  });
}

function killedBy(platform: NodeJS.Platform, leader: Partial<Leader>, systemRoot = 'D:\\Windows'): unknown[] {
  const calls: unknown[] = [];
  killSmokeTree({
    pid: 41,
    exitCode: null,
    signalCode: null,
    kill: (signal) => {
      calls.push(['leader', signal]);
      return true;
    },
    ...leader,
  }, {
    platform,
    systemRoot,
    kill: (pid, signal) => {
      calls.push([pid, signal]);
      throw new Error('ESRCH');
    },
    run: (file, args, options) => { calls.push([file, args, options]); },
  });
  return calls;
}

test('POSIX kills the owned group even after its leader exits or the group is gone', () => {
  const expected = [[-41, 'SIGKILL'], ['leader', 'SIGKILL']];
  assert.deepEqual(killedBy('linux', {}), expected);
  assert.deepEqual(killedBy('darwin', { exitCode: 1 }), expected);
});

test('Windows runs the system taskkill with a limit, and only while the leader is alive', () => {
  for (const [configured, SystemRoot] of [['D:\\Windows', 'D:\\Windows'], ['Windows', 'C:\\Windows']] as const) {
    assert.deepEqual(killedBy('win32', {}, configured), [
      [`${SystemRoot}\\System32\\taskkill.exe`, ['/pid', '41', '/t', '/f'], {
        env: { SystemRoot }, stdio: 'ignore', timeout: 5_000, windowsHide: true,
      }],
      ['leader', 'SIGKILL'],
    ]);
  }
  assert.deepEqual(killedBy('win32', { exitCode: 1 }), []);
  assert.deepEqual(killedBy('win32', { signalCode: 'SIGKILL' }), []);
});

const { stoppedCleanly }: {
  readonly stoppedCleanly: (trial: object) => boolean;
} = await import(new URL('../scripts/windows-job-ready.mjs', import.meta.url).href);

test('a ready Windows job that writes any error output before closing is rejected', () => {
  const clean = {
    ready: true, status: 1, signal: null, timedOut: false, scratchRetired: true,
    errors: [], stdoutBytes: 17, stderrBytes: 0,
  };
  assert.equal(stoppedCleanly(clean), true);
  assert.equal(stoppedCleanly({ ...clean, stderrBytes: 413 }), false);
  assert.equal(stoppedCleanly({ ...clean, stderrBytes: 1 }), false);
});

test('a missing or reserved process ID is never signalled', () => {
  for (const pid of [undefined, 0, 1]) {
    assert.deepEqual(killedBy('linux', { pid }), []);
    assert.deepEqual(killedBy('win32', { pid }), []);
  }
});
