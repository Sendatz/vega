import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { execGit } from '../core/git.js';
import type { VerifyDriverSpec } from '../types.js';
import {
  runFeatureBaseline, runFeatureDrivers, type FeatureDriverOptions,
} from './feature-driver.js';
import { fixtureCommand } from './feature-driver.test.fixture.js';
import {
  assertBlocked,
  baseline,
  enterFeatureDriverGitEnv,
  entry,
  leaveFeatureDriverGitEnv,
  retry,
  setup,
  touch,
  unauthorized,
} from './feature-driver-authorization.test.fixture.js';

before(() => enterFeatureDriverGitEnv());
after(() => leaveFeatureDriverGitEnv());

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
  const beforeObs = (value: string) => ({ ...driver, envTemplate: { MARKER: marker, SVEGA_BEFORE_JSON: value } });
  const scenario = 'A baseline run needs a named scenario.';
  const cases: readonly [Partial<FeatureDriverOptions>, string][] = [
    [{ drivers: [missing] }, 'No approved before observation is fixed in trusted policy.'],
    [{ drivers: [beforeObs('{nope')] }, 'Approved before observation is not valid JSON.'],
    [{ drivers: [beforeObs('{ "retry": 5 }')] }, 'Approved before observation must differ from the expected value.'],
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
