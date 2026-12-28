import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { BoundedCommand, BoundedHost } from './bounded-command.js';
import { runOwnedSchedule, runSingleNodeChild, type UnitChildOutcome } from './test-budget-node.js';

const OUTPUT_LIMIT = 16 * 1024 * 1024;

class FakeStream extends EventEmitter {
  destroy(): void {}
}

class FakeChild extends EventEmitter {
  readonly pid = 4_242;
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  kill(): boolean { return true; }
  unref(): void {}
  end(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

function fakeHost() {
  const children: FakeChild[] = [];
  const requests: BoundedCommand[] = [];
  const reraised: NodeJS.Signals[] = [];
  const timers = new Set<{ readonly ms: number; readonly run: () => void }>();
  const interrupts = new Set<(signal: NodeJS.Signals) => void>();
  let kills = 0;
  const host: BoundedHost = {
    spawn: (request) => {
      const child = new FakeChild();
      requests.push(request);
      children.push(child);
      return child;
    },
    after: (ms, run) => {
      const timer = { ms, run };
      timers.add(timer);
      return () => { timers.delete(timer); };
    },
    killTree: () => { kills += 1; },
    onInterrupt: (run) => {
      interrupts.add(run);
      return () => { interrupts.delete(run); };
    },
    reraise: (signal) => { reraised.push(signal); },
  };
  return {
    host, children, requests, reraised, interrupts,
    kills: () => kills,
    fire: (ms: number): void => {
      const timer = [...timers].find((pending) => pending.ms === ms);
      assert.ok(timer, `no ${ms}ms timer is pending`);
      timers.delete(timer);
      timer.run();
    },
    interrupt: (signal: NodeJS.Signals): void => {
      for (const run of [...interrupts]) run(signal);
    },
  };
}

function runUnit(host: BoundedHost): Promise<UnitChildOutcome> {
  return runSingleNodeChild('/bin/node', ['--test', 'a b.test.js'], '/work', { KEEP: 'yes', SVEGA_SIGNING_KEY: 'removed' }, 500, host);
}

function startUnit() {
  const fake = fakeHost();
  const done = runUnit(fake.host);
  const child = fake.children[0];
  assert.ok(child);
  return { ...fake, child, done };
}

test('an observed unit launches with exact arguments, ignored stdin, bounded output and no signing keys', async () => {
  const unit = startUnit();
  unit.child.end(0);
  await unit.done;
  assert.deepEqual(unit.requests, [{
    command: '/bin/node',
    args: ['--test', 'a b.test.js'],
    cwd: '/work',
    env: { KEEP: 'yes' },
    timeoutMs: 500,
    maxBuffer: OUTPUT_LIMIT,
    stdin: 'ignore',
  }]);
});

test('an observed unit that finishes keeps its exit code and both streams', async () => {
  for (const exitCode of [0, 3]) {
    const unit = startUnit();
    unit.child.stdout.emit('data', Buffer.from('report'));
    unit.child.stderr.emit('data', Buffer.from('warning'));
    unit.child.end(exitCode);
    assert.deepEqual(await unit.done, { exitCode, stdout: 'report', stderr: 'warning' });
  }
});

test('a stopped observed unit is a failed incomplete run even when it exits 0', async () => {
  type Unit = ReturnType<typeof startUnit>;
  const cases: readonly (readonly [string, (unit: Unit) => void])[] = [
    ['unit timed out after 500ms', (unit) => {
      unit.fire(500);
      unit.child.end(0);
    }],
    ['unit timed out after 500ms', (unit) => {
      unit.child.emit('exit', 0, null);
      unit.fire(500);
    }],
    ['Command ended by SIGSEGV', (unit) => { unit.child.end(null, 'SIGSEGV'); }],
    [`stderr exceeded ${OUTPUT_LIMIT} bytes`, (unit) => {
      unit.child.stderr.emit('data', Buffer.alloc(OUTPUT_LIMIT + 1));
      unit.child.end(0);
    }],
    ['Command could not start (ENOENT)', (unit) => {
      unit.child.emit('error', Object.assign(new Error('private-value'), { code: 'ENOENT' }));
      unit.child.end(null);
    }],
  ];
  for (const [incomplete, stop] of cases) {
    const unit = startUnit();
    unit.child.stdout.emit('data', Buffer.from('partial'));
    stop(unit);
    const outcome = await unit.done;
    assert.deepEqual([outcome.exitCode, outcome.incomplete, outcome.stdout], [1, incomplete, 'partial']);
  }
});

test('an interrupted schedule stops every active unit, launches no more and raises the signal once at the end', async () => {
  const fake = fakeHost();
  const outcomes: UnitChildOutcome[] = [];
  let markBegan = (): void => undefined;
  const bothBegan = new Promise<void>((resolve) => { markBegan = resolve; });
  const operation = runOwnedSchedule([2, 0, 1], 2, async (item, _gate, host) => async () => {
    const pending = runUnit(host);
    if (fake.children.length === 2) markBegan();
    outcomes[item] = await pending;
  }, fake.host);

  await bothBegan;
  fake.interrupt('SIGTERM');
  assert.equal(fake.kills(), 2);
  assert.deepEqual(fake.reraised, []);
  for (const child of fake.children) child.end(0);
  await operation;
  assert.equal(fake.children.length, 2);
  assert.deepEqual(outcomes.map(({ exitCode, incomplete }) => [exitCode, incomplete]), [
    [1, 'Interrupted by SIGTERM'],
    [1, 'Command could not start (SIGTERM)'],
    [1, 'Interrupted by SIGTERM'],
  ]);
  assert.deepEqual(fake.reraised, ['SIGTERM']);
  assert.equal(fake.interrupts.size, 0);
});

test('a schedule whose setup fails reports that failure and stops listening for interrupts', async () => {
  const fake = fakeHost();
  const original = new Error('setup failed');
  await assert.rejects(
    runOwnedSchedule([0], 1, () => Promise.reject(original), fake.host),
    (reason: unknown) => reason === original,
  );
  assert.equal(fake.interrupts.size, 0);
  assert.deepEqual(fake.reraised, []);
  assert.equal(fake.children.length, 0);
});
