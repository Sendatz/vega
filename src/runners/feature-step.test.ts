import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { runStep, startStep } from './feature-step.js';
import { serviceFailure } from './service-outcome.js';

const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '' };

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function handles(): string[] {
  return process.getActiveResourcesInfo().filter((name) => /Process|Pipe|Timeout/.test(name)).sort();
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'condition was not reached in time');
    await sleep(5);
  }
}

async function fixture(t: TestContext, source: string): Promise<{ dir: string; command: string }> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const dir = await mkdtemp(join(cacheRoot, 'feature-step-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, 'fixture.cjs');
  await writeFile(script, source);
  return { dir, command: `${quote(process.execPath)} ${quote(script)}` };
}

function holdEventLoop(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const CHANGE = { endedEarly: false, operation: 'change', teardown: undefined, teardownDeclared: false } as const;

const SERVICE = `require('node:fs').writeFileSync('ready', ''); setInterval(() => {}, 1000);`;

test('a successful step reports both outputs, hashes of the raw bytes, and only the given environment', async (t) => {
  const { dir, command } = await fixture(t, `
    process.stdout.write(Buffer.from([0xff, 0xfe, 0x0a]));
    process.stdout.write('out ' + process.env.STEP_VALUE + ' home=' + ('HOME' in process.env) + '\\n');
    process.stderr.write('err line\\n');
  `);

  const outcome = await runStep(command, dir, { ...env, STEP_VALUE: 'given' }, 10_000);

  const stdout = Buffer.concat([Buffer.from([0xff, 0xfe, 0x0a]), Buffer.from('out given home=false\n')]);
  assert.deepEqual(outcome.evidence, {
    command,
    exitCode: 0,
    timedOut: false,
    stdoutSha256: sha256(stdout),
    stderrSha256: sha256('err line\n'),
  });
  assert.match(outcome.tail, /out given home=false/);
  assert.match(outcome.tail, /err line/);
  assert.equal(outcome.signal, null);
  assert.equal(outcome.stoppedByRunner, false);
});

test('a failing step keeps its exit code and a bounded tail while hashing all output', async (t) => {
  const { dir, command } = await fixture(t, `
    process.stdout.write('x'.repeat(10000));
    process.stdout.write('last words', () => process.exit(7));
  `);

  const first = await runStep(command, dir, env, 10_000);
  const second = await runStep(command, dir, env, 10_000);

  assert.equal(first.evidence.exitCode, 7);
  assert.equal(first.evidence.timedOut, false);
  assert.equal(first.evidence.stdoutSha256, sha256(`${'x'.repeat(10_000)}last words`));
  assert.equal(first.evidence.stderrSha256, sha256(''));
  assert.equal(first.tail.length, 2_048);
  assert.ok(first.tail.endsWith('last words'));
  assert.deepEqual(second, first);
});

test('a missing working directory is a launch failure, not an exit or a timeout', async (t) => {
  const { dir, command } = await fixture(t, '');
  const before = handles();

  const running = startStep(command, join(dir, 'missing'), env, 10_000);
  const outcome = await running.done;

  assert.equal(outcome.evidence.exitCode, null);
  assert.equal(outcome.evidence.timedOut, false);
  assert.equal(outcome.stoppedByRunner, false);
  assert.match(outcome.tail, /ENOENT/);
  assert.equal(running.exited(), true);
  assert.equal(await running.stop(), outcome);
  await sleep(20);
  assert.deepEqual(handles(), before);
});

test('a launch failure stays authoritative when the limit is shorter than the launch', async (t) => {
  const { dir, command } = await fixture(t, '');
  const before = handles();

  for (let round = 0; round < 3; round += 1) {
    const outcomes = await Promise.all(Array.from({ length: 16 }, () => runStep(command, join(dir, 'missing'), env, 1)));

    for (const outcome of outcomes) {
      assert.equal(outcome.evidence.timedOut, false);
      assert.equal(outcome.evidence.exitCode, null);
      assert.equal(outcome.signal, null);
      assert.equal(outcome.stoppedByRunner, false);
      assert.match(outcome.tail, /ENOENT/);
      assert.equal(
        serviceFailure(outcome, CHANGE),
        'Service ended without an exit status.',
      );
    }
  }
  await sleep(20);
  assert.deepEqual(handles(), before);
});

function rejected(command: string, tail: string) {
  return {
    evidence: { command, exitCode: null, timedOut: false, stdoutSha256: sha256(''), stderrSha256: sha256('') },
    tail,
    signal: null,
    stoppedByRunner: false,
  };
}

function throwingEnv(thrown: unknown, reads: { count: number }): NodeJS.ProcessEnv {
  return Object.freeze({
    get VALUE(): string {
      reads.count += 1;
      throw thrown;
    },
  });
}

test('a working directory below a file is an immutable completed launch failure', async (t) => {
  const { dir, command } = await fixture(t, '');
  const cwd = join(dir, 'fixture.cjs', 'absent');
  const before = handles();

  const running = startStep(command, cwd, env, 1);
  assert.equal(running.exited(), true);
  const stopped = running.stop();
  assert.equal(stopped, running.done);
  assert.equal(running.stop(), stopped);
  const outcome = await stopped;

  assert.deepEqual(outcome, rejected(command, 'spawn ENOTDIR'));
  assert.ok(Object.isFrozen(outcome));
  assert.ok(Object.isFrozen(outcome.evidence));
  assert.equal(serviceFailure(outcome, CHANGE), 'Service ended without an exit status.');
  assert.deepEqual(await runStep(command, cwd, env, 1), outcome);
  await sleep(20);
  assert.deepEqual(handles(), before);
});

test('a synchronous throw during launch is reported once with its diagnostic code', async (t) => {
  const { dir, command } = await fixture(t, '');
  const reads = { count: 0 };
  const thrown = Object.assign(new Error('unreadable variable'), { code: 'E_UNREADABLE' });

  const running = startStep(command, dir, throwingEnv(thrown, reads), 10_000);

  assert.equal(reads.count, 1);
  assert.equal(running.exited(), true);
  assert.equal(running.stop(), running.done);
  assert.deepEqual(await running.done, rejected(command, 'unreadable variable (E_UNREADABLE)'));
  assert.deepEqual(
    await runStep(command, dir, throwingEnv('text', reads), 10_000),
    rejected(command, 'Step launch failed with a non-Error value'),
  );
  const long = Object.assign(new Error('x'.repeat(10_000)), { code: 'E_LONG' });
  const bounded = await runStep(command, dir, throwingEnv(long, reads), 10_000);
  assert.equal(bounded.tail.length, 2_048);
  assert.ok(bounded.tail.endsWith('x (E_LONG)'));
});

for (const launch of [startStep, runStep]) {
  test(`${launch.name} keeps the launch code when the message prefix falls outside the tail`, async (t) => {
    const { dir, command } = await fixture(t, '');
    const error = Object.assign(new Error(`ENAMETOOLONG: ${'x'.repeat(4_096)}`), { code: 'ENAMETOOLONG' });
    const result = launch(command, dir, throwingEnv(error, { count: 0 }), 1);
    const outcome = await ('done' in result ? result.done : result);

    assert.equal(outcome.evidence.exitCode, null);
    assert.equal(outcome.tail.length, 2_048);
    assert.match(outcome.tail, /ENAMETOOLONG/);
  });

  test(`${launch.name} completes a rejected launch even when the code getter throws`, async (t) => {
    const { dir, command } = await fixture(t, '');
    const error = Object.defineProperty(new Error('cannot read variable'), 'code', {
      get() { throw new Error('diagnostic lookup failed'); },
    });
    const result = launch(command, dir, throwingEnv(error, { count: 0 }), 1);
    if ('done' in result) {
      assert.equal(result.exited(), true);
      assert.equal(result.stop(), result.done);
    }
    const outcome = await ('done' in result ? result.done : result);

    assert.deepEqual(outcome, rejected(command, 'cannot read variable'));
    assert.ok(Object.isFrozen(outcome) && Object.isFrozen(outcome.evidence));
  });
}

test('an asynchronous launch failure has the same immutable shape', async (t) => {
  const { dir, command } = await fixture(t, '');

  const running = startStep(command, join(dir, 'missing'), env, 10_000);
  assert.equal(running.exited(), false);
  const outcome = await running.done;

  assert.deepEqual(outcome, rejected(command, 'spawn /bin/sh ENOENT'));
  assert.ok(Object.isFrozen(outcome));
  assert.ok(Object.isFrozen(outcome.evidence));
});

test('a stop after the limit passed but before the timer ran stays a timeout', async (t) => {
  const { dir, command } = await fixture(t, SERVICE);
  const before = handles();

  const running = startStep(command, dir, env, 100);
  holdEventLoop(150);
  const outcome = await running.stop();

  assert.equal(outcome.evidence.timedOut, true);
  assert.equal(outcome.stoppedByRunner, false);
  assert.equal(outcome.signal, 'SIGKILL');
  await sleep(20);
  assert.deepEqual(handles(), before);
});

test('only explicitly supplied variables reach the step, without parent coverage or input changes', async (t) => {
  const { dir } = await fixture(t, 'process.stdout.write(JSON.stringify([process.pid, process.env.NODE_V8_COVERAGE ?? null, process.env.SUPPLIED, process.env.PARENT_ONLY ?? null]));');
  const parent = join(dir, 'parent.mjs');
  await writeFile(parent, `
    import { runStep } from ${JSON.stringify(new URL('./feature-step.js', import.meta.url).href)};
    const [command, coverage] = process.argv.slice(2);
    const supplied = { PATH: process.env.PATH, SUPPLIED: 'given' };
    if (coverage !== undefined) supplied.NODE_V8_COVERAGE = coverage;
    const before = JSON.stringify(supplied);
    const outcome = await runStep(command, process.cwd(), Object.freeze(supplied), 10000);
    process.stdout.write(JSON.stringify({ tail: outcome.tail, unchanged: JSON.stringify(supplied) === before }));
  `);
  const inherited = join(dir, 'parent coverage');
  const explicit = join(dir, 'explicit coverage');
  await ensureDir(inherited);
  await ensureDir(explicit);

  for (const coverage of [undefined, explicit]) {
    const output = execFileSync(
      process.execPath,
      [parent, `${quote(process.execPath)} fixture.cjs`, ...(coverage === undefined ? [] : [coverage])],
      {
        cwd: dir,
        env: { PATH: env.PATH, NODE_V8_COVERAGE: inherited, PARENT_ONLY: 'parent' },
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
    const observed = JSON.parse(output) as { tail: string; unchanged: boolean };
    const [pid, childCoverage, supplied, parentOnly] = JSON.parse(observed.tail) as [number, string | null, string, string | null];
    const covered = async (directory: string): Promise<boolean> =>
      (await readdir(directory)).some((name) => name.startsWith(`coverage-${pid}-`));

    assert.equal(observed.unchanged, true);
    assert.equal(childCoverage, coverage ?? null);
    assert.equal(supplied, 'given');
    assert.equal(parentOnly, null);
    assert.equal(await covered(inherited), false);
    assert.equal(await covered(explicit), coverage !== undefined);
  }
});

test('a step that outlives its limit is killed and reported as timed out', async (t) => {
  const { dir, command } = await fixture(t, SERVICE);

  const outcome = await runStep(command, dir, env, 500);

  assert.equal(outcome.evidence.timedOut, true);
  assert.equal(outcome.evidence.exitCode, null);
  assert.equal(outcome.signal, 'SIGKILL');
  assert.equal(outcome.stoppedByRunner, false);
  assert.equal(serviceFailure(outcome, CHANGE), 'Service exceeded its lifetime limit.');
});

test('a stop requested first stays a runner stop when the limit passes before the exit is delivered', async (t) => {
  const { dir, command } = await fixture(t, SERVICE);
  const before = handles();

  const running = startStep(command, dir, env, 100);
  const stopped = running.stop();
  holdEventLoop(150);
  assert.equal(running.exited(), false);
  assert.equal(running.stop(), stopped);
  const outcome = await stopped;

  assert.equal(outcome.evidence.timedOut, false);
  assert.equal(outcome.evidence.exitCode, null);
  assert.equal(outcome.signal, 'SIGKILL');
  assert.equal(outcome.stoppedByRunner, true);
  assert.equal(serviceFailure(outcome, CHANGE), undefined);
  assert.equal(await running.stop(), outcome);
  await sleep(20);
  assert.deepEqual(handles(), before);
});

test('a limit reached first stays a timeout when a stop arrives before the exit is delivered', async (t) => {
  const { dir, command } = await fixture(t, SERVICE);
  const before = handles();

  const running = startStep(command, dir, env, 100);
  const stoppedAfterLimit = new Promise<boolean>((resolveStop) => {
    setTimeout(() => {
      const exited = running.exited();
      void running.stop();
      void running.stop();
      resolveStop(exited);
    }, 100);
  });
  holdEventLoop(150);
  assert.equal(await stoppedAfterLimit, false);
  const outcome = await running.done;

  assert.equal(outcome.evidence.timedOut, true);
  assert.equal(outcome.signal, 'SIGKILL');
  assert.equal(outcome.stoppedByRunner, false);
  assert.equal(serviceFailure(outcome, CHANGE), 'Service exceeded its lifetime limit.');
  assert.equal(await running.stop(), outcome);
  await sleep(20);
  assert.deepEqual(handles(), before);
});

test('a stop requested before a launch failure is delivered does not replace it', async (t) => {
  const { dir, command } = await fixture(t, '');
  const before = handles();

  const running = startStep(command, join(dir, 'missing'), env, 1);
  const stopped = running.stop();
  holdEventLoop(20);
  const outcome = await stopped;

  assert.equal(outcome.evidence.timedOut, false);
  assert.equal(outcome.evidence.exitCode, null);
  assert.equal(outcome.stoppedByRunner, false);
  assert.match(outcome.tail, /ENOENT/);
  assert.equal(serviceFailure(outcome, CHANGE), 'Service ended without an exit status.');
  await sleep(20);
  assert.deepEqual(handles(), before);
});

test('stopping an active service is reported as a runner stop and stays stable after close', async (t) => {
  const { dir, command } = await fixture(t, SERVICE);
  const before = handles();

  const running = startStep(command, dir, env, 60_000);
  await until(() => existsSync(join(dir, 'ready')));
  assert.equal(running.exited(), false);
  const outcome = await running.stop();

  assert.equal(outcome.stoppedByRunner, true);
  assert.equal(outcome.signal, 'SIGKILL');
  assert.equal(outcome.evidence.exitCode, null);
  assert.equal(outcome.evidence.timedOut, false);
  assert.equal(serviceFailure(outcome, CHANGE), undefined);
  assert.equal(running.exited(), true);
  assert.equal(await running.stop(), outcome);
  assert.equal(await running.stop(), outcome);
  assert.equal(outcome.stoppedByRunner, true);
  await sleep(20);
  assert.deepEqual(handles(), before);
});

test('a repeated stop between exit and close keeps the runner stop', async (t) => {
  const { dir, command } = await fixture(t, `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: 'inherit' });
    fs.writeFileSync('holder.tmp', String(holder.pid));
    fs.renameSync('holder.tmp', 'holder');
    setInterval(() => {}, 1000);
  `);
  const before = handles();

  const running = startStep(command, dir, env, 60_000);
  await until(() => existsSync(join(dir, 'holder')));
  const holder = Number(await readFile(join(dir, 'holder'), 'utf8'));
  t.after(() => process.kill(holder, 'SIGKILL'));
  void running.stop();
  await until(running.exited);
  const outcome = await running.stop();

  assert.equal(outcome.stoppedByRunner, true);
  await sleep(20);
  assert.deepEqual(handles(), before);
});
