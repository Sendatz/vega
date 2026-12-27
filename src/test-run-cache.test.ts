import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';

interface Worker {
  readonly kill: (signal: NodeJS.Signals) => void;
}

type Start = (item: string, cacheDir: string, track: (worker: Worker) => void) => Promise<string>;

interface RunOptions {
  readonly cacheRoot: string;
  readonly projectRoot: string;
  readonly items: readonly string[];
  readonly limit: number;
  readonly start: Start;
  readonly signals: EventEmitter;
}

interface CacheRun {
  readonly results: readonly (string | undefined)[];
  readonly interrupted: NodeJS.Signals | undefined;
  readonly failures: readonly Error[];
}

const { refuseProjectCache, runWithCache, workerTempEnv }: {
  refuseProjectCache: (cacheRoot: string, projectRoot: string) => void;
  runWithCache: (options: RunOptions) => Promise<CacheRun>;
  workerTempEnv: (cacheDir: string) => Readonly<Record<string, string>>;
} = await import(new URL('../scripts/test-run-cache.mjs', import.meta.url).href);

const callerEntries = ['test-timings-v1.json', 'v8-compile-cache'];

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'svega-run-cache-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectRoot = join(root, 'project');
  const cacheRoot = join(root, 'cache');
  const source = join(projectRoot, 'source.ts');
  mkdirSync(projectRoot);
  mkdirSync(join(cacheRoot, 'v8-compile-cache'), { recursive: true });
  writeFileSync(source, 'source');
  writeFileSync(join(cacheRoot, 'test-timings-v1.json'), '{}');
  const signals = new EventEmitter();
  const run = (items: readonly string[], limit: number, start: Start) =>
    runWithCache({ cacheRoot, projectRoot, items, limit, start, signals });
  return { root, projectRoot, cacheRoot, source, signals, run };
}

function gate() {
  let resolveGate = (): void => undefined;
  const opened = new Promise<void>((resolve) => { resolveGate = resolve; });
  return { opened, open: (): void => { resolveGate(); } };
}

async function drainPromises(): Promise<void> {
  await null;
  await new Promise<void>((resolve) => { process.nextTick(resolve); });
}

test('every temporary directory variable of a worker names its run cache', () => {
  const cacheDir = join(tmpdir(), 'run-example');
  assert.deepEqual(workerTempEnv(cacheDir), { TMPDIR: cacheDir, TMP: cacheDir, TEMP: cacheDir });
});

test('workers share one cache up to the limit and only that cache is removed', async (t) => {
  const { cacheRoot, signals, run } = fixture(t);
  const directories = new Set<string>();
  let active = 0;
  let peak = 0;
  const outcome = await run(['a', 'b', 'c'], 2, async (item, cacheDir) => {
    directories.add(cacheDir);
    writeFileSync(join(cacheDir, item), item);
    peak = Math.max(peak, ++active);
    await drainPromises();
    active -= 1;
    return item.toUpperCase();
  });
  assert.deepEqual(outcome, { results: ['A', 'B', 'C'], interrupted: undefined, failures: [] });
  assert.equal(directories.size, 1);
  assert.equal(peak, 2);
  assert.deepEqual(readdirSync(cacheRoot).sort(), callerEntries);
  assert.deepEqual(signals.eventNames(), []);
});

test('a finished run leaves the cache of a concurrent run in place', async (t) => {
  const { cacheRoot, run } = fixture(t);
  const hold = gate();
  let slowFile = '';
  const slow = run(['slow'], 1, async (item, cacheDir) => {
    slowFile = join(cacheDir, item);
    writeFileSync(slowFile, item);
    await hold.opened;
    return readFileSync(slowFile, 'utf8');
  });
  const fast = await run(['fast'], 1, async (item, cacheDir) => {
    assert.equal(existsSync(join(cacheDir, 'slow')), false);
    return item;
  });
  assert.deepEqual(fast.failures, []);
  assert.equal(existsSync(slowFile), true);
  hold.open();
  assert.deepEqual((await slow).results, ['slow']);
  assert.deepEqual(readdirSync(cacheRoot).sort(), callerEntries);
});

test('a failed launch starts nothing more and waits for active workers before cleanup', async (t) => {
  const { cacheRoot, signals, run } = fixture(t);
  const hold = gate();
  const started: string[] = [];
  let runCache = '';
  const pending = run(['bad', 'active', 'queued'], 2, async (item, cacheDir) => {
    started.push(item);
    runCache = cacheDir;
    if (item === 'bad') throw new Error('launch failed');
    await hold.opened;
    return item;
  });
  await drainPromises();
  assert.equal(existsSync(runCache), true);
  hold.open();
  const { results, failures } = await pending;
  assert.deepEqual(started, ['bad', 'active']);
  assert.deepEqual(results, [undefined, 'active', undefined]);
  assert.deepEqual(failures.map(({ message }) => message), ['launch failed']);
  assert.deepEqual(readdirSync(cacheRoot).sort(), callerEntries);
  assert.deepEqual(signals.eventNames(), []);
});

test('an interrupt reaches only active workers and cleanup waits for all of them', async (t) => {
  for (const [first, second] of [['SIGINT', 'SIGTERM'], ['SIGTERM', 'SIGINT']] as const) {
    const { cacheRoot, signals, run } = fixture(t);
    const holds = { a: gate(), b: gate() };
    const kills: string[] = [];
    const started: string[] = [];
    let runCache = '';
    const pending = run(['a', 'b', 'queued'], 2, async (item, cacheDir, track) => {
      started.push(item);
      runCache = cacheDir;
      track({ kill: (signal) => { kills.push(`${item} ${signal}`); } });
      await (item === 'a' ? holds.a : holds.b).opened;
      return item;
    });
    signals.emit(first, first);
    assert.deepEqual(kills, [`a ${first}`, `b ${first}`]);
    holds.a.open();
    await drainPromises();
    assert.equal(existsSync(runCache), true);
    signals.emit(second, second);
    assert.deepEqual(kills.slice(2), [`b ${second}`]);
    holds.b.open();
    assert.deepEqual(await pending, { results: ['a', 'b', undefined], interrupted: first, failures: [] });
    assert.deepEqual(started, ['a', 'b']);
    assert.deepEqual(readdirSync(cacheRoot).sort(), callerEntries);
    assert.deepEqual(signals.eventNames(), []);
  }
});

test('a replaced or missing cache is reported with its path and never deleted', async (t) => {
  const { projectRoot, source, signals, run } = fixture(t);
  const replacements: readonly ((path: string) => void)[] = [
    (path) => { mkdirSync(path); writeFileSync(join(path, 'source.ts'), 'source'); },
    (path) => { symlinkSync(projectRoot, path, 'junction'); },
    () => undefined,
  ];
  for (const [index, replace] of replacements.entries()) {
    let runCache = '';
    const { results, failures } = await run(['a'], 1, async (item, cacheDir) => {
      runCache = cacheDir;
      renameSync(cacheDir, `${cacheDir}-moved`);
      replace(cacheDir);
      return item;
    });
    assert.deepEqual(results, ['a']);
    assert.equal(failures.length, 1);
    const reason = index < 2
      ? 'another entry replaced the created directory and was left intact'
      : 'the created directory is no longer at this path';
    assert.equal(failures[0]?.message, `test run cache cleanup failed for ${runCache}: ${reason}`);
    assert.equal(existsSync(join(runCache, 'source.ts')), index < 2);
    assert.equal(existsSync(`${runCache}-moved`), true);
  }
  assert.equal(readFileSync(source, 'utf8'), 'source');
  assert.deepEqual(signals.eventNames(), []);
});

test('a failed signal setup starts no worker and still attempts every cleanup', async (t) => {
  const { cacheRoot, signals, run } = fixture(t);
  signals.on('removeListener', (signal: string | symbol) => {
    throw new Error(`${String(signal)} removal failed`);
  });
  signals.on = (signal, listener) => {
    signals.addListener(signal, listener);
    if (signal === 'SIGTERM') throw new Error('setup failed');
    return signals;
  };
  const { results, failures } = await run(['a'], 1, async () => assert.fail('no worker may start'));
  assert.deepEqual(results, [undefined]);
  assert.deepEqual(failures.map(({ message }) => message), [
    'could not listen for interrupts: setup failed',
    'could not stop listening for SIGINT: SIGINT removal failed',
    'could not stop listening for SIGTERM: SIGTERM removal failed',
  ]);
  assert.deepEqual(readdirSync(cacheRoot).sort(), callerEntries);
  assert.deepEqual(signals.eventNames(), ['removeListener']);
});

test('cleanup removes links to the project without following them', async (t) => {
  const { cacheRoot, projectRoot, source, run } = fixture(t);
  const { failures } = await run(['a'], 1, async (item, cacheDir) => {
    symlinkSync(projectRoot, join(cacheDir, 'project'), 'junction');
    return item;
  });
  assert.deepEqual(failures, []);
  assert.equal(readFileSync(source, 'utf8'), 'source');
  assert.deepEqual(readdirSync(cacheRoot).sort(), callerEntries);
});

test('a cache root inside the project is refused, directly or through a link', async (t) => {
  const { root, projectRoot, source, signals } = fixture(t);
  const inside = join(projectRoot, 'cache');
  const alias = join(root, 'alias');
  const dangling = join(root, 'dangling');
  const missing = join(inside, 'missing', 'child');
  const external = join(root, 'project-cache');
  mkdirSync(inside);
  symlinkSync(inside, alias, 'junction');
  symlinkSync(join(projectRoot, 'absent'), dangling, 'junction');
  for (const cacheRoot of [projectRoot, inside, alias, missing, relative(process.cwd(), missing), join(alias, 'missing')]) {
    assert.throws(() => refuseProjectCache(cacheRoot, projectRoot), /outside the project/);
  }
  assert.throws(() => refuseProjectCache(dangling, projectRoot), { code: 'ENOENT' });
  const belowFile = process.platform === 'win32' ? /outside the project/ : /ENOTDIR/;
  assert.throws(() => refuseProjectCache(join(source, 'child'), projectRoot), belowFile);
  for (const cacheRoot of [root, join(external, 'child')]) refuseProjectCache(cacheRoot, projectRoot);
  assert.equal(existsSync(external), false);
  const start: Start = async () => assert.fail('no worker may start');
  for (const cacheRoot of [projectRoot, inside, alias]) {
    await assert.rejects(runWithCache({ cacheRoot, projectRoot, items: ['a'], limit: 1, start, signals }), /outside the project/);
  }
  assert.deepEqual(readdirSync(projectRoot).sort(), ['cache', 'source.ts']);
  assert.deepEqual(readdirSync(inside), []);
  assert.deepEqual(signals.eventNames(), []);
});

test('a terminal hangup stops queued work and removes the run cache after active workers finish', async (t) => {
  const { cacheRoot, signals, run } = fixture(t);
  const holds = { a: gate(), b: gate() };
  const kills: string[] = [];
  const started: string[] = [];
  let runCache = '';
  const pending = run(['a', 'b', 'queued'], 2, async (item, cacheDir, track) => {
    started.push(item);
    runCache = cacheDir;
    track({ kill: (signal) => { kills.push(`${item} ${signal}`); } });
    await (item === 'a' ? holds.a : holds.b).opened;
    return item;
  });
  signals.emit('SIGHUP', 'SIGHUP');
  assert.deepEqual(kills, ['a SIGHUP', 'b SIGHUP']);
  holds.a.open();
  await drainPromises();
  assert.equal(existsSync(runCache), true);
  signals.emit('SIGINT', 'SIGINT');
  assert.deepEqual(kills.slice(2), ['b SIGINT']);
  holds.b.open();
  assert.deepEqual(await pending, { results: ['a', 'b', undefined], interrupted: 'SIGHUP', failures: [] });
  assert.deepEqual(started, ['a', 'b']);
  assert.deepEqual(readdirSync(cacheRoot).sort(), callerEntries);
  assert.deepEqual(signals.eventNames(), []);
});
