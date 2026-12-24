import assert from 'node:assert/strict';
import { readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { after, before, describe, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { VerifyDriverSpec } from '../types.js';
import { runFeatureBaseline, runFeatureDrivers } from './feature-driver.js';
import { enterFeatureDriverGitEnv, leaveFeatureDriverGitEnv } from './feature-driver-authorization.test.fixture.js';
import { fastReadinessClock, featureDriverFixture, fixtureCommand } from './feature-driver.test.fixture.js';

type Service = Pick<VerifyDriverSpec, 'diagnose' | 'teardown'> & { readonly start: string };
type Scenario = 'cli' | 'change' | 'baseline' | 'web' | 'unready';

const recordPid = 'echo "$$" > "$SERVICE_PID"';
const stopWithFixture = `
  import { existsSync } from 'node:fs';
  setInterval(() => {
    if (!existsSync(process.env.SERVICE_PID)) process.exit(1);
  }, 50).unref();
`;
const guardServer = `export NODE_OPTIONS="--import=data:text/javascript,${encodeURIComponent(stopWithFixture)}"`;
const gone = '! kill -0 "$(cat "$SERVICE_PID")" 2>/dev/null';
const exercise = `printf '{"retry":%s}' "$(tr -cd 0-9 < src/old/pay.ts)" > "$SVEGA_OBSERVED_JSON"`;
const signalled = 'Service exited with a signal.';
const earlyZero = 'Service exited before teardown; the start command must stay in the foreground.';
const driverTimeoutMs = 10_000;
const realServer = `${guardServer}; ${recordPid}; exec ${fixtureCommand('serve')}`;
const healthyThenRefused = `${fixtureCommand('probe')} || exit 2; exit 1`;

function endsOnClose(command: string) {
  return {
    start: `ulimit -c 0; ${recordPid}; while [ ! -e "$SVEGA_TMP_DIR/closing" ]; do
      test -f "$SERVICE_PID" || exit 1
      sleep 0.01
    done; ${command}`,
    diagnose: 'test -s "$SERVICE_PID"',
    teardown: `touch "$SVEGA_TMP_DIR/closing"; until ${gone}; do sleep 0.01; done`,
  };
}

function endsEarly(command: string) {
  return {
    start: `${recordPid}; ${command}`,
    diagnose: `until [ -s "$SERVICE_PID" ] && ${gone}; do sleep 0.01; done`,
    teardown: 'true',
  };
}

function running(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

async function verifyShutdown(file: string): Promise<number | undefined> {
  const raw = await readFile(file, 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (raw === undefined) return undefined;
  const pid = Number(raw);
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
  if (!running(pid)) return pid;
  await unlink(file);
  const deadline = performance.now() + 2_000;
  while (running(pid)) {
    assert.ok(performance.now() < deadline, `service ${pid} survived cleanup`);
    await delay(10);
  }
  assert.fail(`the driver left service ${pid} running`);
}

async function runOne(
  t: TestContext, scenario: Scenario, service: Service, readinessClock = fastReadinessClock,
  waitForEarlyExit = false,
) {
  const before = scenario === 'baseline';
  const web = scenario === 'web' || scenario === 'unready';
  const retry = scenario === 'change' || before;
  const fixture = await featureDriverFixture(t, retry ? { retryTemplate: true } : undefined);
  const { repoRoot, headSha } = fixture;
  const pidFile = join(dirname(repoRoot), 'service.pid');
  const command = retry
    ? (before ? `${exercise}; grep -q 'retry = 5' src/old/pay.ts || exit 1` : exercise)
    : fixtureCommand(scenario === 'unready' ? 'web' : 'cli');
  const driver: VerifyDriverSpec = {
    id: 'd', kind: web ? 'web' : retry ? 'custom' : 'api', timeoutMs: driverTimeoutMs,
    exercise: waitForEarlyExit ? `until [ -s "$SERVICE_PID" ] && ${gone}; do sleep 0.01; done; ${command}` : command,
    envTemplate: { SERVICE_PID: pidFile, ...(before ? { SVEGA_BEFORE_JSON: '{"retry":3}' } : {}) },
    ...service,
  };
  const run = before ? runFeatureBaseline : runFeatureDrivers;
  let pid: number | undefined;
  const report = await run({
    ...fixture, headSha,
    featureMap: [{ id: 'f', driverId: 'd', coveredFiles: ['src/old'], required: true, scenario: retry ? 'retries five times' : 'answer' }],
    drivers: [driver], authorization: { trust: 'trusted', approvedDriverIds: ['d'] },
    expected: { f: retry ? '{"retry":5}' : '{"answer":"42"}' },
    readinessClock,
  }).finally(async () => { pid = await verifyShutdown(pidFile); });
  const [feature] = report.features;
  assert.equal(report.features.length, 1);
  assert.ok(feature?.workdir, JSON.stringify(feature?.reasons));
  assert.equal(report.status, feature.status);
  assert.ok(pid, JSON.stringify(feature.reasons));
  if (web) assert.equal(Number(await readFile(join(feature.workdir, 'tmp', 'service.pid'), 'utf8')), pid);
  const { steps } = feature;
  assert.equal(steps.start?.timedOut, false);
  if (service.teardown === undefined) assert.equal(steps.teardown, undefined);
  else assert.equal(steps.teardown?.timedOut, false);
  if (scenario !== 'unready') {
    if (service.diagnose !== undefined) assert.equal(steps.diagnose?.exitCode, 0);
    assert.equal(steps.exercise?.exitCode, before ? 1 : 0);
    assert.deepEqual(feature.observed, retry ? { retry: before ? 3 : 5 } : { answer: '42' });
  } else {
    assert.equal(Number(await readFile(join(feature.workdir, 'tmp', 'service.closed'), 'utf8')), pid);
  }
  return feature;
}

async function checkExit(
  t: TestContext, scenario: Scenario, service: Service, exit: number | null, failures: readonly string[], teardown = 0,
  waitForEarlyExit = false,
) {
  const feature = await runOne(t, scenario, service, undefined, waitForEarlyExit);
  const before = scenario === 'baseline';
  assert.equal(feature.steps.start?.exitCode, exit);
  if (service.teardown !== undefined) assert.equal(feature.steps.teardown?.exitCode, teardown);
  assert.deepEqual(feature.reasons, before ? ['Exercise exited with 1: ', ...failures] : failures);
  assert.equal(feature.status, before || failures.length > 0 ? 'fail' : 'pass');
  if (before && failures.length === 0) assert.equal(feature.reproduced, true);
  else assert.equal('reproduced' in feature, false);
}

describe('feature driver service', { concurrency: 6 }, () => {
before(enterFeatureDriverGitEnv);
after(leaveFeatureDriverGitEnv);

test('failed teardown fails the feature and still reaps the service', async (t) => {
  const feature = await runOne(t, 'web', {
    start: realServer,
    diagnose: fixtureCommand('probe'), teardown: 'exit 7',
  });
  assert.equal(feature.status, 'fail');
  assert.deepEqual(feature.reasons, ['Teardown exited with 7: ']);
  assert.equal(feature.steps.teardown?.exitCode, 7);
  assert.equal(feature.steps.start?.exitCode, null);
});

test('a service that never becomes ready fails diagnosis and is torn down', async (t) => {
  let now = 0;
  const feature = await runOne(t, 'unready', {
    start: realServer, diagnose: healthyThenRefused, teardown: fixtureCommand('teardown'),
  }, {
    now: () => now,
    sleep: () => {
      now += driverTimeoutMs;
      return Promise.resolve();
    },
  });
  assert.equal(now, driverTimeoutMs);
  assert.equal(feature.status, 'fail');
  assert.deepEqual(feature.reasons, ['Diagnose failed: the probe produced no output.']);
  assert.equal(feature.steps.diagnose?.exitCode, 1);
  assert.equal(feature.steps.exercise, undefined);
  assert.equal(feature.observed, undefined);
  assert.equal(feature.steps.teardown?.exitCode, 0);
});

test('an early service failure overrides a matching exercise', async (t) => {
  await checkExit(t, 'cli', { start: `${recordPid}; exit 23`, teardown: 'true' }, 23,
    ['Service exited with 23.'], 0, true);
});

test('teardown preserves service exit codes and distinguishes a runner stop from an early signal', async (t) => {
  await checkExit(t, 'cli', endsOnClose('exit 0'), 0, []);
  await checkExit(t, 'cli', endsOnClose('exit 23'), 23, ['Service exited with 23.']);
  await checkExit(t, 'cli', { ...endsOnClose('exit 0'), teardown: 'true' }, null, []);
  await checkExit(t, 'cli', endsEarly('kill -TERM "$$"'), null, [signalled]);
});

test('a service failure during a successful teardown voids the reproduction', async (t) => {
  await checkExit(t, 'baseline', endsOnClose('exit 23'), 23, ['Service exited with 23.']);
});

test('a crash signal during a successful teardown fails both operations', async (t) => {
  for (const name of ['ABRT', 'SEGV', 'USR1']) {
    const crash = endsOnClose(`kill -${name} "$$"`);
    await checkExit(t, 'baseline', crash, null, [signalled]);
    await checkExit(t, 'change', crash, null, [signalled]);
  }
});

test('a termination signal requested by teardown keeps the result', async (t) => {
  for (const name of ['TERM', 'INT', 'KILL']) {
    const stop = endsOnClose(`kill -${name} "$$"`);
    await checkExit(t, 'baseline', stop, null, []);
    await checkExit(t, 'change', stop, null, []);
  }
});

test('exit 143 is accepted only during successful teardown of a live service on change', async (t) => {
  const stop = endsOnClose('exit 143');
  await checkExit(t, 'change', stop, 143, []);
  await checkExit(t, 'baseline', stop, 143, ['Service exited with 143.']);
  await checkExit(t, 'change', endsEarly('exit 143'), 143, ['Service exited with 143.']);
  await checkExit(t, 'change', { ...stop, teardown: `${stop.teardown}; exit 7` }, 143,
    ['Teardown exited with 7: ', 'Service exited with 143.'], 7);
  await checkExit(t, 'change', endsOnClose('exit 137'), 137, ['Service exited with 137.']);
});

test('a service that kills itself before teardown voids the reproduction', async (t) => {
  await checkExit(t, 'baseline', endsEarly('kill -KILL "$$"'), null, [signalled]);
});

test('a service that exits zero before shutdown fails even with a declared teardown', async (t) => {
  const early = { start: `${recordPid}; exit 0` };
  await checkExit(t, 'cli', { ...early, teardown: 'true' }, 0, [earlyZero], 0, true);
  await checkExit(t, 'cli', early, 0, [earlyZero], 0, true);
  await checkExit(t, 'baseline', early, 0, [earlyZero], 0, true);
});

});
