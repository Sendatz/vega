import assert from 'node:assert/strict';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { execGit } from '../core/git.js';
import type { VerifyDriverSpec } from '../types.js';
import {
  runFeatureBaseline, runFeatureDrivers, type FeatureDriverOptions, type FeatureDriverReport,
} from './feature-driver.js';
import { featureDriverFixture, fixtureCommand } from './feature-driver.test.fixture.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_ATTR_NOSYSTEM = '1';

const touch = 'touch "$MARKER"';
const entry = { id: 'f', coveredFiles: ['src/old'], driverId: 'd', required: true };
const retry = { ...entry, scenario: 'retries five times' };
const unauthorized = 'Driver d is not authorized by trust policy.';

async function setup(t: TestContext) {
  const fixture = await featureDriverFixture(t);
  const marker = join(dirname(fixture.repoRoot), 'launched');
  const driver: VerifyDriverSpec = {
    id: 'd', kind: 'cli', timeoutMs: 10_000, exercise: `${touch}; ${fixtureCommand('cli')}`, envTemplate: { MARKER: marker },
  };
  const options: FeatureDriverOptions = {
    ...fixture, featureMap: [entry], drivers: [driver], expected: { f: '{"answer":"42"}' },
    authorization: { trust: 'trusted', approvedDriverIds: ['d'] },
  };
  return { options, marker, driver };
}

async function baseline(t: TestContext) {
  const { options, marker } = await setup(t);
  const driver: VerifyDriverSpec = {
    id: 'd', kind: 'custom', timeoutMs: 10_000, envTemplate: { MARKER: marker, SVEGA_BEFORE_JSON: '{ "retry": 3 }' },
    exercise: `${touch}; printf '{"retry":%s}' "$(tr -cd 0-9 < "$SVEGA_REPO_ROOT/src/old/pay.ts")" > "$SVEGA_OBSERVED_JSON";
      grep -q 'retry = 5' "$SVEGA_REPO_ROOT/src/old/pay.ts" || exit 1`,
  };
  const run = { ...options, featureMap: [retry], drivers: [driver], expected: { f: '{"retry":5}' } };
  return { options: run, marker, driver };
}

async function assertBlocked(report: FeatureDriverReport, marker: string, reason: string | RegExp, label = String(reason)) {
  assert.equal(report.status, 'fail', label);
  assert.equal(report.features.length, 1, label);
  const [feature] = report.features;
  assert.ok(feature, label);
  assert.equal(feature.featureId, entry.id, label);
  assert.equal(feature.driverId, entry.driverId, label);
  assert.equal(feature.status, 'blocked', label);
  if (typeof reason === 'string') assert.deepEqual(feature.reasons, [reason], label);
  else assert.match(feature.reasons.join('\n'), reason, label);
  assert.deepEqual(feature.steps, {}, label);
  assert.deepEqual(feature.artifacts, [], label);
  assert.equal('workdir' in feature, false, label);
  assert.equal('reproduced' in feature, false, label);
  assert.ok(report.runDir, label);
  assert.deepEqual(await readdir(report.runDir), [], label);
  await assert.rejects(readFile(marker), { code: 'ENOENT' }, label);
}

test('never runs unapproved, untrusted, undefined or duplicate drivers', async (t) => {
  const { options, driver, marker } = await setup(t);
  const cases: readonly [Partial<FeatureDriverOptions>, string][] = [
    [{ authorization: { trust: 'trusted', approvedDriverIds: [] } }, unauthorized],
    [{ authorization: { trust: 'untrusted', approvedDriverIds: ['d'] } }, unauthorized],
    [{ authorization: { trust: 'changed', approvedDriverIds: ['d'] } }, unauthorized],
    [{ authorization: { trust: 'not-needed', approvedDriverIds: ['d'] } }, unauthorized],
    [{ drivers: [] }, 'No driver is defined for d.'],
    [{ drivers: [driver, { ...driver, exercise: touch }] }, 'Driver d is defined more than once.'],
  ];
  for (const [overrides, reason] of cases) {
    await assertBlocked(await runFeatureDrivers({ ...options, ...overrides }), marker, reason, JSON.stringify(overrides));
  }
});

test('blocks missing or malformed expectations and accepts a trusted template fallback', async (t) => {
  const { options, driver, marker } = await setup(t);
  const missing = { ...options, expected: {} };
  await assertBlocked(await runFeatureDrivers(missing), marker, 'No independent expected value is fixed in trusted policy.');
  const fallback = { ...driver, envTemplate: { MARKER: marker, SVEGA_EXPECTED_JSON: '{"answer":"42"}' } };
  for (const candidate of [driver, fallback]) {
    const report = await runFeatureDrivers({ ...options, drivers: [candidate], expected: { f: '{nope' } });
    await assertBlocked(report, marker, 'Expected value in trusted policy is not valid JSON.');
  }
  const report = await runFeatureDrivers({ ...missing, drivers: [fallback] });
  assert.equal(report.status, 'pass');
  assert.equal(report.features[0]?.status, 'pass');
  assert.equal(report.features[0]?.steps.exercise?.exitCode, 0);
  assert.deepEqual(report.features[0]?.expected, { answer: '42' });
  assert.deepEqual(report.features[0]?.observed, { answer: '42' });
  assert.equal(await readFile(marker, 'utf8'), '');
});

test('a baseline refuses a dirty caller before any driver step can overwrite its draft', async (t) => {
  const cases = [
    { kind: 'tracked edit', file: 'README.md', staged: false, code: ' M' },
    { kind: 'staged only', file: 'README.md', staged: true, code: 'M ' },
    { kind: 'untracked', file: 'draft.txt', staged: false, code: '??' },
    { kind: 'staged deletion', file: 'README.md', staged: true, deleted: true, code: 'D ' },
  ];
  for (const { kind, file, staged, deleted, code } of cases) {
    const { options, marker, driver } = await baseline(t);
    const { repoRoot } = options;
    const draft = join(repoRoot, file);
    if (deleted) await rm(draft);
    else await writeFile(draft, 'user draft\n');
    if (staged) await execGit(repoRoot, ['add', file]);
    const status = await execGit(repoRoot, ['status', '--porcelain']);
    assert.equal(status, `${code} ${file}\n`, kind);
    const index = await execGit(repoRoot, ['ls-files', '--stage']);
    const guarded = {
      ...driver, envTemplate: { ...driver.envTemplate, DRAFT: draft }, start: touch, diagnose: touch,
      teardown: `${touch}; echo finished > "$DRAFT"`,
    };
    const report = await runFeatureBaseline({ ...options, drivers: [guarded] });
    await assertBlocked(report, marker, 'A baseline run needs a clean target worktree; commit or move uncommitted changes first.', kind);
    if (deleted) await assert.rejects(readFile(draft), { code: 'ENOENT' }, kind);
    else assert.equal(await readFile(draft, 'utf8'), 'user draft\n', kind);
    assert.equal(await execGit(repoRoot, ['status', '--porcelain']), status, kind);
    assert.equal(await execGit(repoRoot, ['ls-files', '--stage']), index, kind);
    assert.equal((await execGit(repoRoot, ['rev-parse', 'HEAD'])).trim(), options.headSha, kind);
    assert.equal((await execGit(repoRoot, ['worktree', 'list'])).trim().split('\n').length, 1, kind);
  }
});

test('a baseline needs the evaluated checkout, trust, a named scenario and a distinct before observation', async (t) => {
  const { options, marker, driver } = await baseline(t);
  const missing = { ...driver, envTemplate: { MARKER: marker } };
  const before = (value: string) => ({ ...driver, envTemplate: { MARKER: marker, SVEGA_BEFORE_JSON: value } });
  const scenario = 'A baseline run needs a named scenario.';
  const cases: readonly [Partial<FeatureDriverOptions>, string][] = [
    [{ drivers: [missing] }, 'No approved before observation is fixed in trusted policy.'],
    [{ drivers: [before('{nope')] }, 'Approved before observation is not valid JSON.'],
    [{ drivers: [before('{ "retry": 5 }')] }, 'Approved before observation must differ from the expected value.'],
    [{ featureMap: [{ ...retry, scenario: '  ' }] }, scenario],
    [{ featureMap: [entry] }, scenario],
    [{ authorization: { trust: 'untrusted', approvedDriverIds: ['d'] } }, unauthorized],
  ];
  for (const [overrides, reason] of cases) {
    await assertBlocked(await runFeatureBaseline({ ...options, ...overrides }), marker, reason, JSON.stringify(overrides));
  }
  await execGit(options.repoRoot, ['checkout', '--detach', options.baseSha]);
  const stale = await runFeatureBaseline({ ...options, drivers: [missing] });
  await assertBlocked(stale, marker, 'Target worktree HEAD is not the evaluated head commit.');

  await execGit(options.repoRoot, ['checkout', '--detach', options.headSha]);
  const trusted = await runFeatureBaseline(options);
  const [feature] = trusted.features;
  assert.equal(trusted.status, 'fail');
  assert.equal(feature?.reproduced, true, JSON.stringify(feature?.reasons));
  assert.equal(feature.steps.exercise?.exitCode, 1);
  assert.deepEqual(feature.observed, { retry: 3 });
  assert.equal(await readFile(marker, 'utf8'), '');
});

test('a start command that asks to daemonize is refused before any step launches', async (t) => {
  const { options, marker, driver } = await setup(t);
  const reason = /run the service in the foreground/;
  const requests = [
    'true --detach', 'true --daemonize', 'true --daemonize yes', 'true --detach=true', 'true "--detach"',
    'setsid true', 'nohup true &', 'FOO=1 exec /usr/bin/nohup true', 'env A=b setsid -f true',
    'true --daemonize \\\n  yes', 'true --daemonize \\\n  ""', 'true --daemonize \\\n', 'true \\\n  --detach',
    'true --daemonize\nno', 'true --daemonize; no', 'true --daemonize \\\\\n  no', 'true # \\\nsetsid true', 'se\\\ntsid true',
    '2>"$SVEGA_TMP_DIR/start log" nohup true', '>>log <in setsid true', '12> \\\n log nohup true', '2>&1 >|log <>rw nohup true',
    'true --daemonize >log', 'true --daemonize 0>log', 'true --daemonize <&0 yes', 'true --daemonize=yes>log',
    'true --daemonize 2\\\n>log', 'true --daemonize 2\\\n\\\n>log',
  ];
  for (const request of requests) {
    for (const teardown of [touch, `${touch}; exit 7`]) {
      const blocked: VerifyDriverSpec = {
        ...driver, kind: 'api', start: `${touch}; ${request}`, diagnose: touch, exercise: touch, teardown,
      };
      const report = await runFeatureDrivers({ ...options, drivers: [blocked] });
      await assertBlocked(report, marker, reason, JSON.stringify({ request, teardown }));
    }
  }
  const before = await baseline(t);
  const drivers = [{ ...before.driver, start: `${touch}; true --detach` }];
  await assertBlocked(await runFeatureBaseline({ ...before.options, drivers }), before.marker, reason);
});

test('foreground start commands that only mention or disable daemonization still run', async (t) => {
  const { options, driver } = await setup(t);
  const serve = fixtureCommand('serve');
  const starts = [
    `${serve} --daemonize no`,
    `${serve} --detach=false`,
    `echo "pass --detach to setsid or nohup"; ${serve}`,
    `echo nohup setsid; ${serve} # never --daemonize`,
    `${serve} --daemonize \\\n  no`,
    `${serve} --daemon\\\nize=\\\nno`,
    `${serve} "--daemonize" "n\\\no"`,
    `${serve} --daemonize 2>"$SVEGA_TMP_DIR/start.log" no`,
    `${serve} --daemonize 2\\\n>"$SVEGA_TMP_DIR/start.log" no`,
    `${serve} --daemonize 2\\\n\\\n>"$SVEGA_TMP_DIR/start.log" no`,
    `${serve} --daemonize >&2 \\\n  no`,
    `${serve} --daemonize=0>"$SVEGA_TMP_DIR/start.log"`,
    `>"$SVEGA_TMP_DIR/nohup" ${serve} >&2`,
    `echo a2>"$SVEGA_TMP_DIR/nohup" '>' nohup \\> setsid; ${serve}`,
  ];
  for (const start of starts) {
    const foreground: VerifyDriverSpec = {
      ...driver, kind: 'web', start, diagnose: fixtureCommand('probe'), teardown: fixtureCommand('teardown'),
    };
    const report = await runFeatureDrivers({ ...options, drivers: [foreground] });
    const [feature] = report.features;
    assert.equal(feature?.status, 'pass', `${start} ${JSON.stringify(feature?.reasons)}`);
    assert.equal(report.status, 'pass', start);
    assert.equal(feature.steps.start?.command, start);
    assert.equal(feature.steps.diagnose?.exitCode, 0, start);
    assert.equal(feature.steps.exercise?.exitCode, 0, start);
    assert.deepEqual(feature.observed, { answer: '42' }, start);
    assert.equal(feature.steps.teardown?.exitCode, 0, start);
  }
});
