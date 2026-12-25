import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, type PathLike, type RmOptions,
} from 'node:fs';
import fsPromises, { writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { VerifyPackConfig } from '../types.js';
import { runBounded, type BoundedChild, type BoundedCommand, type BoundedHost } from './bounded-command.js';
import type { OwnedProcess } from './process-tree.js';
import { fixture } from './specialized-runners.test.fixture.js';
import { runUiVerify, type VerifyReport } from './verify.js';

type Interrupt = (signal: NodeJS.Signals) => void;

class FakeChild extends EventEmitter {
  readonly pid = 4_242;
  readonly stdout = Object.assign(new EventEmitter(), { destroy: () => undefined });
  readonly stderr = Object.assign(new EventEmitter(), { destroy: () => undefined });
  kill(): boolean { return true; }
  unref(): void {}
  end(code: number): void {
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

class InstanceHost implements BoundedHost {
  readonly #host: BoundedHost;
  constructor(host: BoundedHost) { this.#host = host; }
  spawn(request: BoundedCommand): BoundedChild { return this.#host.spawn(request); }
  after(ms: number, run: () => void): () => void { return this.#host.after(ms, run); }
  killTree(child: OwnedProcess): void { this.#host.killTree(child); }
  onInterrupt(run: Interrupt): () => void { return this.#host.onInterrupt(run); }
  reraise(signal: NodeJS.Signals): void { this.#host.reraise(signal); }
}

function sharedHost(): (host: BoundedHost) => BoundedHost {
  const spawns: BoundedHost['spawn'][] = [];
  let shared: BoundedHost | undefined;
  return (host) => {
    spawns.push(host.spawn);
    return shared ??= new InstanceHost({
      ...host, spawn: (request) => spawns.shift()?.(request) ?? assert.fail('no launch is pending'),
    });
  };
}

interface Launched {
  readonly child: FakeChild;
  readonly cacheDir: string;
  readonly reportPath: string;
  readonly done: Promise<VerifyReport>;
}

async function setup(t: TestContext) {
  const { root, worktreeRoot, cachePaths } = await fixture(t);
  const configPath = join(root, 'external.config.mjs');
  await writeFile(configPath, 'export default {};');
  const listeners = new Set<Interrupt>();
  const timers = new Set<{ readonly ms: number; readonly run: () => void }>();
  const delivered: { readonly signal: NodeJS.Signals; readonly caches: readonly string[] }[] = [];
  let kills = 0;
  const caches = () => readdirSync(cachePaths.evidenceDir).filter((name) => name.startsWith('transform-cache-'));
  const hostFor = (spawn: BoundedHost['spawn']): BoundedHost => ({
    spawn,
    after: (ms, run) => {
      const timer = { ms, run };
      timers.add(timer);
      return () => { timers.delete(timer); };
    },
    killTree: () => { kills += 1; },
    onInterrupt: (run) => {
      listeners.add(run);
      return () => { listeners.delete(run); };
    },
    reraise: (signal) => { if (listeners.size === 0) delivered.push({ signal, caches: caches() }); },
  });
  const verify = (host: BoundedHost, packConfig: VerifyPackConfig = {}) =>
    runUiVerify({ worktreeRoot, cachePaths, configPath, packConfig, host });
  const launch = (
    packConfig?: VerifyPackConfig, wrap: (host: BoundedHost) => BoundedHost = (host) => host,
  ) => new Promise<Launched>((resolve) => {
    const child = new FakeChild();
    const done: Promise<VerifyReport> = verify(wrap(hostFor(({ env }) => {
      const cacheDir = env.PLAYWRIGHT_TRANSFORM_CACHE_DIR;
      const reportPath = env.SVEGA_REPORT_PATH;
      assert.ok(cacheDir && reportPath);
      writeFileSync(join(cacheDir, 'transient.js'), 'transient');
      writeFileSync(reportPath, '{}');
      resolve({ child, cacheDir, reportPath, done });
      return child;
    })), packConfig);
  });
  return {
    root, hostFor, verify, launch, caches, delivered,
    kills: () => kills,
    interrupt: (signal: NodeJS.Signals) => { for (const run of [...listeners]) run(signal); },
    fire: (ms: number) => {
      const timer = [...timers].find((pending) => pending.ms === ms);
      assert.ok(timer, `no ${ms}ms timer is pending`);
      timers.delete(timer);
      timer.run();
    },
    assertReleased: () => { assert.deepEqual([listeners.size, timers.size], [0, 0]); },
  };
}

const errorOf = (report: VerifyReport) => report.status === 'error' ? report.error : report.status;

async function duringRemoval(t: TestContext, cacheDir: string, act: () => unknown, settle: () => Promise<VerifyReport>) {
  const original = fsPromises.rm;
  const mocked = t.mock.method(fsPromises, 'rm', async (path: PathLike, options?: RmOptions) => {
    if (path === cacheDir) await act();
    return original(path, options);
  });
  syncBuiltinESMExports();
  try {
    return await settle();
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

test('an uninterrupted UI verification passes, removes its cache and delivers no signal', async (t) => {
  const { launch, caches, delivered, kills, assertReleased } = await setup(t);
  const { child, reportPath, done } = await launch();
  child.end(0);
  assert.equal((await done).status, 'pass');
  assert.deepEqual([caches(), delivered, kills()], [[], [], 0]);
  assert.equal(readFileSync(reportPath, 'utf8'), '{}');
  assertReleased();
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  test(`UI verification removes its cache and keeps its report before delivering ${signal}`, async (t) => {
    const { launch, interrupt, delivered, kills, assertReleased } = await setup(t);
    const { child, reportPath, done } = await launch();
    interrupt(signal);
    assert.equal(kills(), 1);
    child.end(0);
    assert.deepEqual(delivered, []);
    assert.equal(errorOf(await done), `Interrupted by ${signal}`);
    assert.deepEqual(delivered, [{ signal, caches: [] }]);
    assert.equal(readFileSync(reportPath, 'utf8'), '{}');
    assertReleased();
  });
}

const instanceRuns = [
  ['a normal', undefined, 'pass', 0],
  ['an interrupted', 'SIGTERM', 'Interrupted by SIGTERM', 1],
] as const;

for (const [name, signal, outcome, expectedKills] of instanceRuns) {
  test(`a class instance host with private state supports ${name} UI verification`, async (t) => {
    const { launch, interrupt, caches, delivered, kills, assertReleased } = await setup(t);
    const { child, reportPath, done } = await launch({}, (host) => new InstanceHost(host));
    if (signal !== undefined) interrupt(signal);
    child.end(0);
    assert.equal(errorOf(await done), outcome);
    assert.deepEqual([caches(), kills()], [[], expectedKills]);
    assert.deepEqual(delivered, signal === undefined ? [] : [{ signal, caches: [] }]);
    assert.equal(readFileSync(reportPath, 'utf8'), '{}');
    assertReleased();
  });
}

test('an interrupt before the UI command starts prevents the launch and leaves no cache', async (t) => {
  const { hostFor, verify, delivered, assertReleased } = await setup(t);
  const host = hostFor(() => assert.fail('must not start'));
  const report = await verify({
    ...host,
    onInterrupt: (run) => {
      queueMicrotask(() => { run('SIGTERM'); });
      return host.onInterrupt(run);
    },
  });
  assert.equal(errorOf(report), 'Command could not start (SIGTERM)');
  assert.deepEqual(delivered, [{ signal: 'SIGTERM', caches: [] }]);
  assertReleased();
});

test('a failed cleanup is reported with the interruption and the signal is still delivered once', async (t) => {
  const { root, launch, interrupt, delivered, assertReleased } = await setup(t);
  const { child, cacheDir, done } = await launch();
  renameSync(cacheDir, join(root, 'moved-cache'));
  mkdirSync(cacheDir);
  interrupt('SIGINT');
  child.end(0);
  const error = errorOf(await done);
  assert.ok(error.startsWith(
    `Interrupted by SIGINT\nCould not remove Playwright transform cache ${cacheDir}: `), error);
  assert.deepEqual(delivered, [{ signal: 'SIGINT', caches: [basename(cacheDir)] }]);
  assertReleased();
});

test('an interrupt after a UI timeout keeps the timeout and is delivered after cleanup', async (t) => {
  const { launch, interrupt, fire, delivered, kills, assertReleased } = await setup(t);
  const { done } = await launch({ timeoutMs: 7 });
  fire(7);
  interrupt('SIGHUP');
  fire(2_000);
  assert.equal(errorOf(await done), 'Timed out after 7ms');
  assert.equal(kills(), 1);
  assert.deepEqual(delivered, [{ signal: 'SIGHUP', caches: [] }]);
  assertReleased();
});

const duringCleanup = [
  ['a completed run', undefined, 'pass', 'SIGTERM'],
  ['an interrupted run', 'SIGHUP', 'Interrupted by SIGHUP', 'SIGHUP'],
] as const;

for (const [name, earlier, outcome, signal] of duringCleanup) {
  test(`repeated interrupts while cleaning up ${name} deliver only the first signal`, async (t) => {
    const { launch, interrupt, delivered, assertReleased } = await setup(t);
    const { child, cacheDir, done } = await launch();
    const report = await duringRemoval(t, cacheDir, () => {
      interrupt('SIGTERM');
      interrupt('SIGINT');
    }, () => {
      if (earlier !== undefined) interrupt(earlier);
      child.end(0);
      return done;
    });
    assert.equal(errorOf(report), outcome);
    assert.deepEqual(delivered, [{ signal, caches: [] }]);
    assertReleased();
  });
}

test('concurrent UI verifications all clean up before a shared interrupt is delivered', async (t) => {
  const { launch, interrupt, caches, delivered, assertReleased } = await setup(t);
  const first = await launch();
  const second = await launch();
  try {
    interrupt('SIGINT');
    first.child.end(0);
    assert.equal(errorOf(await first.done), 'Interrupted by SIGINT');
    assert.equal(existsSync(first.cacheDir), false);
    assert.deepEqual(caches(), [basename(second.cacheDir)]);
    assert.deepEqual(delivered, []);
  } finally {
    second.child.end(0);
    await second.done;
  }
  assert.deepEqual(delivered, [{ signal: 'SIGINT', caches: [] }]);
  assertReleased();
});

for (const removing of [false, true]) {
  for (const later of [undefined, 'SIGINT'] as const) {
    const moment = removing ? 'removes its cache' : 'settles';
    test(`a run started while an interrupted one ${moment} ${later === undefined ? 'passes' : `stops on ${later}`} before the first signal is delivered`, async (t) => {
      const { launch, interrupt, delivered, assertReleased } = await setup(t);
      const host = sharedHost();
      const first = await launch({}, host);
      const started: Launched[] = [];
      const startSecond = async () => {
        interrupt('SIGTERM');
        started.push(await launch({}, host));
      };
      if (!removing) await startSecond();
      const report = await duringRemoval(t, first.cacheDir, () => removing ? startSecond() : undefined, () => {
        first.child.end(0);
        return first.done;
      });
      assert.equal(errorOf(report), removing ? 'pass' : 'Interrupted by SIGTERM');
      assert.deepEqual(delivered, []);
      const [second] = started;
      assert.ok(second);
      if (later !== undefined) interrupt(later);
      second.child.end(0);
      assert.equal(errorOf(await second.done), later === undefined ? 'pass' : 'Interrupted by SIGINT');
      assert.deepEqual(delivered, [{ signal: 'SIGTERM', caches: [] }]);
      assertReleased();
    });
  }
}

test('a reused host delivers one signal per overlapping group and carries none into later runs', async (t) => {
  const { launch, interrupt, delivered, assertReleased } = await setup(t);
  const host = sharedHost();
  const first = await launch({}, host);
  const second = await launch({}, host);
  interrupt('SIGTERM');
  interrupt('SIGINT');
  second.child.end(0);
  await second.done;
  assert.deepEqual(delivered, []);
  first.child.end(0);
  await first.done;
  assert.deepEqual(delivered.splice(0), [{ signal: 'SIGTERM', caches: [] }]);
  for (const [signal, outcome] of [[undefined, 'pass'], ['SIGHUP', 'Interrupted by SIGHUP']] as const) {
    const { child, done } = await launch({}, host);
    if (signal !== undefined) interrupt(signal);
    child.end(0);
    assert.equal(errorOf(await done), outcome);
    assert.deepEqual(delivered, signal === undefined ? [] : [{ signal, caches: [] }]);
  }
  assertReleased();
});

test('an interrupted host delivers its signal without waiting for or affecting another host', async (t) => {
  const interrupted = await setup(t);
  const other = await setup(t);
  const first = await interrupted.launch({}, sharedHost());
  const second = await other.launch({}, sharedHost());
  interrupted.interrupt('SIGTERM');
  first.child.end(0);
  await first.done;
  assert.deepEqual(interrupted.delivered, [{ signal: 'SIGTERM', caches: [] }]);
  second.child.end(0);
  assert.equal(errorOf(await second.done), 'pass');
  assert.deepEqual(other.delivered, []);
  interrupted.assertReleased();
  other.assertReleased();
});

test('other bounded commands wait for active UI cleanup and otherwise deliver as they settle', async (t) => {
  const { root, hostFor, launch, interrupt, delivered, assertReleased } = await setup(t);
  const run = (child: FakeChild) => runBounded(
    { command: 'tool', cwd: root, env: {}, timeoutMs: 9, maxBuffer: 8 }, hostFor(() => child));
  const ui = await launch();
  const shared = new FakeChild();
  const sharedDone = run(shared);
  interrupt('SIGINT');
  shared.end(0);
  assert.equal((await sharedDone).stopped, 'interrupt');
  assert.deepEqual(delivered, []);
  ui.child.end(0);
  await ui.done;
  assert.deepEqual(delivered.splice(0), [{ signal: 'SIGINT', caches: [] }]);

  const alone = new FakeChild();
  const aloneDone = run(alone);
  interrupt('SIGTERM');
  alone.end(0);
  assert.deepEqual(delivered, [{ signal: 'SIGTERM', caches: [] }]);
  assert.equal((await aloneDone).stopped, 'interrupt');
  assertReleased();
});
