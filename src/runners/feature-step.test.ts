import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ensureDir } from '../core/cache.js';
import { BOUND, handles, HELD_PIPES, SERVICE, settled, startService, virtualClock } from './feature-step-clock.test.fixture.js';
import { runStep, startStep } from './feature-step.js';
import { fixture, quote, rejected, sha256 } from './feature-step.test.fixture.js';
import { serviceFailure } from './service-outcome.js';

const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '' };
const runFile = promisify(execFile);

const CHANGE = { endedEarly: false, operation: 'change', teardown: undefined, teardownDeclared: false } as const;

test('a successful step reports both outputs, hashes of the raw bytes, and only the given environment', BOUND, async (t) => {
  const { dir, command } = await fixture(t, `
    process.stdout.write(Buffer.from([0xff, 0xfe, 0x0a]));
    process.stdout.write('out ' + process.env.STEP_VALUE + ' home=' + ('HOME' in process.env) + '\\n');
    process.stderr.write('err line\\n');
  `);
  virtualClock(t);

  const outcome = await runStep(command, dir, { ...env, STEP_VALUE: 'given' }, 10_000);

  const stdout = Buffer.concat([Buffer.from([0xff, 0xfe, 0x0a]), Buffer.from('out given home=false\n')]);
  assert.deepEqual(outcome.evidence, {
    command, exitCode: 0, timedOut: false,
    stdoutSha256: sha256(stdout), stderrSha256: sha256('err line\n'),
  });
  assert.match(outcome.tail, /out given home=false/);
  assert.match(outcome.tail, /err line/);
  assert.equal(outcome.signal, null);
  assert.equal(outcome.stoppedByRunner, false);
});

test('a failing step keeps its exit code and a bounded tail while hashing all output', BOUND, async (t) => {
  const { dir, command } = await fixture(t, `
    process.stdout.write('x'.repeat(10000));
    process.stdout.write('last words', () => process.exit(7));
  `);
  virtualClock(t);

  const [first, second] = await Promise.all([runStep(command, dir, env, 10_000), runStep(command, dir, env, 10_000)]);

  assert.equal(first.evidence.exitCode, 7);
  assert.equal(first.evidence.timedOut, false);
  assert.equal(first.evidence.stdoutSha256, sha256(`${'x'.repeat(10_000)}last words`));
  assert.equal(first.evidence.stderrSha256, sha256(''));
  assert.equal(first.tail.length, 2_048);
  assert.ok(first.tail.endsWith('last words'));
  assert.deepEqual(second, first);
});

test('a missing working directory is a launch failure, not an exit or a timeout', BOUND, async (t) => {
  const { dir, command } = await fixture(t, '');
  virtualClock(t);
  const before = handles();

  const running = startStep(command, join(dir, 'missing'), env, 10_000);
  const outcome = await running.done;

  assert.equal(outcome.evidence.exitCode, null);
  assert.equal(outcome.evidence.timedOut, false);
  assert.equal(outcome.stoppedByRunner, false);
  assert.match(outcome.tail, /ENOENT/);
  assert.equal(running.exited(), true);
  assert.equal(await running.stop(), outcome);
  await settled(before);
});

test('a launch failure stays authoritative when the limit is shorter than the launch', BOUND, async (t) => {
  const { dir, command } = await fixture(t, '');
  const clock = virtualClock(t);
  const before = handles();

  for (let round = 0; round < 3; round += 1) {
    const pending = Array.from({ length: 16 }, () => runStep(command, join(dir, 'missing'), env, 1));
    clock.advance(1);
    const outcomes = await Promise.all(pending);

    for (const outcome of outcomes) {
      assert.equal(outcome.evidence.timedOut, false);
      assert.equal(outcome.evidence.exitCode, null);
      assert.equal(outcome.signal, null);
      assert.equal(outcome.stoppedByRunner, false);
      assert.match(outcome.tail, /ENOENT/);
      assert.equal(serviceFailure(outcome, CHANGE), 'Service ended without an exit status.');
    }
  }
  await settled(before);
});

test('a working directory below a file is an immutable completed launch failure', BOUND, async (t) => {
  const { dir, command } = await fixture(t, '');
  const cwd = join(dir, 'fixture.cjs', 'absent');
  virtualClock(t);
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
  await settled(before);
});

test('an asynchronous launch failure has the same immutable shape', BOUND, async (t) => {
  const { dir, command } = await fixture(t, '');
  virtualClock(t);

  const running = startStep(command, join(dir, 'missing'), env, 10_000);
  assert.equal(running.exited(), false);
  const outcome = await running.done;

  assert.deepEqual(outcome, rejected(command, 'spawn /bin/sh ENOENT'));
  assert.ok(Object.isFrozen(outcome));
  assert.ok(Object.isFrozen(outcome.evidence));
});

test('a stop after the limit passed but before the timer ran stays a timeout', BOUND, async (t) => {
  const { dir, command } = await fixture(t, SERVICE);
  const clock = virtualClock(t);
  const before = handles();

  const { running } = await startService(t, command, dir, env, 100);
  clock.pass(150);
  const outcome = await running.stop();

  assert.equal(outcome.evidence.timedOut, true);
  assert.equal(outcome.stoppedByRunner, false);
  assert.equal(outcome.signal, 'SIGKILL');
  await settled(before);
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

  await Promise.all(([undefined, explicit] as const).map(async (coverage) => {
    const { stdout: output } = await runFile(
      process.execPath,
      [parent, `${quote(process.execPath)} fixture.cjs`, ...(coverage === undefined ? [] : [coverage])],
      { cwd: dir, env: { PATH: env.PATH, NODE_V8_COVERAGE: inherited, PARENT_ONLY: 'parent' }, encoding: 'utf8' },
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
  }));
});

test('a step that outlives its limit is killed and reported as timed out', BOUND, async (t) => {
  const { dir, command } = await fixture(t, SERVICE);
  const clock = virtualClock(t);

  const { running } = await startService(t, command, dir, env, 80);
  clock.advance(80);
  const outcome = await running.done;

  assert.equal(outcome.evidence.timedOut, true);
  assert.equal(outcome.evidence.exitCode, null);
  assert.equal(outcome.signal, 'SIGKILL');
  assert.equal(outcome.stoppedByRunner, false);
  assert.equal(serviceFailure(outcome, CHANGE), 'Service exceeded its lifetime limit.');
});

test('a stop requested first stays a runner stop when the limit passes before the exit is delivered', BOUND, async (t) => {
  const { dir, command } = await fixture(t, SERVICE);
  const clock = virtualClock(t);
  const before = handles();

  const { running } = await startService(t, command, dir, env, 100);
  const stopped = running.stop();
  clock.advance(150);
  assert.equal(running.exited(), false);
  assert.equal(running.stop(), stopped);
  const outcome = await stopped;

  assert.equal(outcome.evidence.timedOut, false);
  assert.equal(outcome.evidence.exitCode, null);
  assert.equal(outcome.signal, 'SIGKILL');
  assert.equal(outcome.stoppedByRunner, true);
  assert.equal(serviceFailure(outcome, CHANGE), undefined);
  assert.equal(await running.stop(), outcome);
  await settled(before);
});

test('a limit reached first stays a timeout when a stop arrives before the exit is delivered', BOUND, async (t) => {
  const { dir, command } = await fixture(t, SERVICE);
  const clock = virtualClock(t);
  const before = handles();

  const { running } = await startService(t, command, dir, env, 100);
  const stoppedAfterLimit = new Promise<boolean>((r) => setTimeout(() => {
    const exited = running.exited(); void running.stop(); void running.stop(); r(exited);
  }, 100));
  clock.advance(150);
  assert.equal(await stoppedAfterLimit, false);
  const outcome = await running.done;

  assert.equal(outcome.evidence.timedOut, true);
  assert.equal(outcome.signal, 'SIGKILL');
  assert.equal(outcome.stoppedByRunner, false);
  assert.equal(serviceFailure(outcome, CHANGE), 'Service exceeded its lifetime limit.');
  assert.equal(await running.stop(), outcome);
  await settled(before);
});

test('a stop requested before a launch failure is delivered does not replace it', BOUND, async (t) => {
  const { dir, command } = await fixture(t, '');
  const clock = virtualClock(t);
  const before = handles();

  const running = startStep(command, join(dir, 'missing'), env, 1);
  const stopped = running.stop();
  clock.advance(20);
  const outcome = await stopped;

  assert.equal(outcome.evidence.timedOut, false);
  assert.equal(outcome.evidence.exitCode, null);
  assert.equal(outcome.stoppedByRunner, false);
  assert.match(outcome.tail, /ENOENT/);
  assert.equal(serviceFailure(outcome, CHANGE), 'Service ended without an exit status.');
  await settled(before);
});

test('stopping an active service is reported as a runner stop and stays stable after close', BOUND, async (t) => {
  const { dir, command } = await fixture(t, SERVICE);
  virtualClock(t);
  const before = handles();

  const { running } = await startService(t, command, dir, env, 60_000);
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
  await settled(before);
});

test('a repeated stop between exit and close keeps the runner stop', BOUND, async (t) => {
  const { dir, command } = await fixture(t, HELD_PIPES);
  const clock = virtualClock(t);
  const before = handles();

  const { running, child, ready } = await startService(t, command, dir, env, 60_000);
  const holder = Number(ready);
  assert.ok(holder > 0);
  t.after(() => process.kill(holder, 'SIGKILL'));
  let closed = false;
  child.once('close', () => { closed = true; });
  const exit = once(child, 'exit');
  void running.stop();
  await exit;
  assert.equal(running.exited(), true);
  const repeated = running.stop();
  assert.equal(closed, false);
  clock.advance(2_000);
  const outcome = await repeated;

  assert.equal(outcome.stoppedByRunner, true);
  await settled(before);
});
