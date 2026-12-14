import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { VerifyDriverSpec } from '../types.js';
import { runFeatureDrivers } from './feature-driver.js';
import { featureDriverFixture, fixtureCommand } from './feature-driver.test.fixture.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_ATTR_NOSYSTEM = '1';

type Role = 'leader' | 'service' | 'child' | 'holder';

function signal(pid: number, value: 0 | 'SIGKILL'): boolean {
  try {
    return process.kill(pid, value);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

async function readPid(dir: string, role: Role): Promise<number | undefined> {
  try {
    const pid = Number(await readFile(join(dir, role + '.pid'), 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid);
    return pid;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function runOne(t: TestContext, driver: Omit<VerifyDriverSpec, 'id'>, roles: readonly Role[]) {
  const started = performance.now();
  const options = await featureDriverFixture(t);
  const pidDir = dirname(options.repoRoot);
  const envTemplate = { PID_DIR: pidDir, FIXTURE_NODE: process.execPath };
  const pending = new Set(roles);
  try {
    const report = await runFeatureDrivers({
      ...options,
      featureMap: options.featureMap.filter((entry) => entry.id === 'pay-cli'),
      drivers: [{ ...driver, id: 'cli', envTemplate }],
    });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 20_000, `driver took ${elapsed}ms`);
    assert.equal(report.features.length, 1);
    const [feature] = report.features;
    assert.ok(feature?.workdir, JSON.stringify(feature?.reasons));
    assert.equal(report.status, feature.status);
    const seen = new Set<number>();
    for (const role of roles) {
      const pid = await readPid(pidDir, role);
      assert.ok(pid, `missing ${role} pid`);
      seen.add(pid);
      const alive = signal(pid, 0);
      if (!alive) pending.delete(role);
      assert.equal(alive, role === 'holder', `unexpected liveness of ${role} ${pid}`);
    }
    assert.equal(seen.size, roles.length);
    const state = pending.size === 0 ? 'gone' : 'alive';
    t.diagnostic(`${Math.round(elapsed)}ms, ${roles.join('/')} ${[...seen].join('/')} ${state} at return, ${JSON.stringify(feature.reasons)}`);
    return feature;
  } finally {
    await Promise.all([...pending].map(async (role) => {
      const pid = await readPid(pidDir, role);
      if (pid === undefined || !signal(pid, 'SIGKILL')) return;
      const deadline = performance.now() + 2_000;
      while (signal(pid, 0)) {
        assert.ok(performance.now() < deadline, `${role} ${pid} survived cleanup`);
        await delay(10);
      }
      t.diagnostic(`removed ${role} ${pid}`);
    }));
  }
}

test('a hung exercise is bounded and its process group is killed', async (t) => {
  const feature = await runOne(t, {
    kind: 'custom', timeoutMs: 500,
    exercise: 'echo $$ > "$PID_DIR/leader.pid"; sleep 60 & echo $! > "$PID_DIR/child.pid"; wait',
  }, ['leader', 'child']);
  assert.equal(feature.status, 'fail');
  assert.deepEqual(feature.reasons, ['Exercise exceeded 500ms.']);
  assert.equal(feature.steps.exercise?.timedOut, true);
  assert.equal(feature.steps.exercise.exitCode, null);
});

async function failedTeardown(t: TestContext, teardown: string) {
  const feature = await runOne(t, {
    kind: 'api', exercise: fixtureCommand('cli'), teardown, timeoutMs: 5_000,
    start: `echo $$ > "$PID_DIR/leader.pid"; sh -c 'sleep 30 & echo $! > "$PID_DIR/child.pid"; echo $$ > "$PID_DIR/service.pid"; wait'; true`,
    diagnose: 'test -s "$PID_DIR/service.pid" && kill -0 "$(cat "$PID_DIR/service.pid")" && kill -0 "$(cat "$PID_DIR/child.pid")"',
  }, ['leader', 'service', 'child']);
  assert.equal(feature.status, 'fail');
  assert.equal(feature.steps.diagnose?.exitCode, 0);
  assert.equal(feature.steps.exercise?.exitCode, 0);
  assert.deepEqual(feature.observed, { answer: '42' });
  assert.equal(feature.steps.start?.exitCode, null);
  assert.equal(feature.steps.start.timedOut, false);
  assert.equal(feature.steps.teardown?.timedOut, false);
  return feature;
}

test('a failed teardown still stops the foreground service and its descendant', async (t) => {
  const feature = await failedTeardown(t, 'exit 7');
  assert.deepEqual(feature.reasons, ['Teardown exited with 7: ']);
  assert.equal(feature.steps.teardown?.exitCode, 7);
});

test('a rejected teardown launch still stops the foreground service and its descendant', async (t) => {
  const command = 'true\0';
  const feature = await failedTeardown(t, command);
  assert.equal(feature.reasons.length, 1);
  assert.match(feature.reasons[0] ?? '', /^Teardown exited with null: .*null bytes.*\(ERR_INVALID_ARG_VALUE\)$/);
  const empty = createHash('sha256').digest('hex');
  assert.deepEqual(feature.steps.teardown, {
    command, exitCode: null, timedOut: false, stdoutSha256: empty, stderrSha256: empty,
  });
});

const holdOutput = `"$FIXTURE_NODE" -e '
  const child = require("node:child_process").spawn("sleep", ["20"], { detached: true, stdio: "inherit" });
  try {
    require("node:fs").writeFileSync(process.env.PID_DIR + "/holder.pid", String(child.pid));
    child.unref();
  } catch (error) {
    child.kill();
    throw error;
  }
'`;

test('a process that left the group cannot keep a step open', async (t) => {
  const feature = await runOne(t, {
    kind: 'custom', exercise: `${fixtureCommand('cli')} && ${holdOutput}`,
  }, ['holder']);
  assert.equal(feature.status, 'pass', JSON.stringify(feature.reasons));
  assert.deepEqual(feature.observed, { answer: '42' });
});

test('a timely exit stays successful while another process holds the output', async (t) => {
  const feature = await runOne(t, {
    kind: 'custom', timeoutMs: 1_900,
    exercise: `echo '{"answer":"42"}' > "$SVEGA_OBSERVED_JSON" && ${holdOutput}`,
  }, ['holder']);
  assert.equal(feature.steps.exercise?.exitCode, 0);
  assert.equal(feature.steps.exercise.timedOut, false);
  assert.equal(feature.status, 'pass', JSON.stringify(feature.reasons));
  assert.deepEqual(feature.observed, { answer: '42' });
});
