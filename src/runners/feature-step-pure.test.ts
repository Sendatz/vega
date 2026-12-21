import assert from 'node:assert/strict';
import test from 'node:test';
import { runStep, startStep } from './feature-step.js';
import { fixture, rejected, throwingEnv } from './feature-step.test.fixture.js';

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
