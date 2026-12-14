import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { planFeature, type PlannedFeature } from '../core/feature-plan.js';
import type { Candidate } from './candidate.js';
import { observeCandidate } from './candidate-observation.js';
import { blocked, evidenceOf, type FeatureDriverEvidence, type FeatureDriverReport } from './driver-evidence.js';
import type { FeatureDriverOptions } from './feature-driver-types.js';

const cache = resolveCacheRoot();
const candidate: Candidate = {
  repoRoot: join(cache, 'candidate'), baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), trunkSha: 'c'.repeat(40),
  candidateSha: 'd'.repeat(40), candidateTreeSha: 'e'.repeat(40), changedPaths: ['src/app.ts'],
};
const origin = { packId: 'fixture', scope: 'repo' } as const;
const web: PlannedFeature['driver'] = {
  id: 'web', kind: 'web', exercise: 'test-web', origin,
  envTemplate: { SVEGA_EXPECTED_JSON: 'true', SVEGA_BEFORE_JSON: 'false' },
};
const cli: PlannedFeature['driver'] = {
  id: 'cli', kind: 'cli', exercise: 'test-cli', origin, envTemplate: { SVEGA_EXPECTED_JSON: 'true' },
};

function plan(id: string, driver: PlannedFeature['driver']): PlannedFeature {
  const entry = { id, driverId: driver.id, coveredFiles: ['src/**'], scenario: id, required: true, origin };
  const result = planFeature(entry, { featureMap: [entry], drivers: [driver], isTrusted: () => true, bug: false });
  if (typeof result === 'string') assert.fail(result);
  return result;
}

const guest = plan('guest', web);
const member = plan('member', { ...web });
const search = plan('search', cli);

function evidence({ entry, driver }: PlannedFeature, before = false): FeatureDriverEvidence {
  const exercise = {
    command: driver.exercise, exitCode: before ? 1 : 0, timedOut: false,
    stdoutSha256: 'a'.repeat(64), stderrSha256: 'b'.repeat(64),
  };
  return evidenceOf(entry, {
    status: before ? 'fail' : 'pass', reasons: before ? ['Exercise exited with 1.'] : [],
    expected: true, observed: !before, workdir: cache, steps: { exercise }, artifacts: [],
    ...(before ? { reproduced: true } : {}),
  });
}

function report(status: FeatureDriverReport['status'], ...features: FeatureDriverEvidence[]): FeatureDriverReport {
  return {
    status, baseSha: candidate.trunkSha, headSha: candidate.candidateSha, changedPaths: candidate.changedPaths,
    uncoveredPaths: [], requiredFeatureIds: features.map(({ featureId }) => featureId), features,
  };
}

async function noBaseline(): Promise<never> {
  assert.fail('Unexpected baseline run.');
}

test('runs only planned drivers and joins reordered changes and policy baselines by feature id', async (t) => {
  await ensureDir(cache);
  const root = await mkdtemp(join(cache, 'candidate observation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function withArtifact(feature: PlannedFeature, before: boolean, bytes: Buffer): Promise<FeatureDriverEvidence> {
    const workdir = join(root, before ? 'before' : 'after', feature.entry.id);
    await ensureDir(join(workdir, 'evidence'));
    await writeFile(join(workdir, 'evidence', 'screen.bin'), bytes);
    const artifacts = [{ path: 'screen.bin', sha256: createHash('sha256').update(bytes).digest('hex') }];
    return { ...evidence(feature, before), workdir, artifacts };
  }
  const fixed = Buffer.from([0, 255]);
  const broken = Buffer.from([255, 0]);
  const calls: FeatureDriverOptions[] = [];
  const result = await observeCandidate(candidate, [guest, search, member], relative(process.cwd(), root),
    async (options: FeatureDriverOptions) => {
      calls.push(options);
      return report('pass', evidence(member), await withArtifact(guest, false, fixed), evidence(search));
    },
    async (options: FeatureDriverOptions) => {
      calls.push(options);
      return report('fail', evidence(member, true), await withArtifact(guest, true, broken));
    });
  const common = {
    repoRoot: candidate.repoRoot, baseSha: candidate.trunkSha, headSha: candidate.candidateSha,
    cacheRoot: join(resolve(root), 'runs'),
  };
  assert.deepEqual(calls, [
    {
      ...common, featureMap: [guest.entry, search.entry, member.entry], drivers: [web, cli],
      authorization: { trust: 'trusted', approvedDriverIds: ['web', 'cli'] },
    },
    {
      ...common, featureMap: [guest.entry, member.entry], drivers: [web],
      authorization: { trust: 'trusted', approvedDriverIds: ['web'] },
    },
  ]);
  if ('reasons' in result) assert.fail(result.reasons.join(' '));
  const [first, second, third] = result.records;
  assert.deepEqual(result.records.map(({ featureId }) => featureId), ['guest', 'search', 'member']);
  assert.equal(first?.observed, 'true');
  assert.deepEqual(first?.artifacts, [{ path: 'screen.bin', bytes: fixed }]);
  assert.equal(first?.before?.featureId, 'guest');
  assert.equal(first?.before?.failureReason, 'false');
  assert.equal(first?.before?.exitCode, 1);
  assert.deepEqual(first?.before?.artifacts, [{ path: 'screen.bin', bytes: broken }]);
  assert.equal(second?.before, undefined);
  assert.equal(third?.before?.featureId, 'member');
});

test('a plan without before observations needs only a passing change', async () => {
  const result = await observeCandidate(candidate, [search], cache, async () => report('pass', evidence(search)), noBaseline);
  if ('reasons' in result) assert.fail(result.reasons.join(' '));
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]?.featureId, 'search');
  assert.equal(result.records[0]?.before, undefined);
});

test('all failed changes identify the feature and prevent a baseline', async () => {
  const failed = report('fail',
    { ...evidence(guest), status: 'fail', reasons: ['Wrong observation.', 'Missing screenshot.'] },
    blocked(member.entry, 'No approved driver.'));
  assert.deepEqual(await observeCandidate(candidate, [guest, member], cache, async () => failed, noBaseline), {
    reasons: ['guest: Wrong observation. Missing screenshot.', 'member: No approved driver.'],
  });
});

test('incomplete, mismatched and inconsistent changes prevent a baseline', async () => {
  const pass = evidence(guest);
  const cases = [
    report('none'), report('pass'), report('pass', pass, pass), report('pass', pass, evidence(member)),
    report('fail', pass), report('none', pass), report('pass', { ...pass, status: 'fail' }),
    report('pass', { ...pass, driverId: 'cli' }), report('pass', { ...pass, steps: {} }),
  ];
  for (const invalid of cases) {
    const result = await observeCandidate(candidate, [guest], cache, async () => invalid, noBaseline);
    assert.ok('reasons' in result && result.reasons.length > 0, JSON.stringify(invalid));
  }
});

test('only a failing baseline with exactly one reproduced failure per required feature is accepted', async () => {
  const before = evidence(guest, true);
  const { reproduced: _reproduced, ...unconfirmed } = before;
  const cases = [
    report('fail'), report('fail', before, before), report('fail', before, evidence(member, true)),
    report('pass', before), report('none', before), report('fail', unconfirmed),
    report('fail', { ...before, status: 'pass' }), report('fail', { ...before, status: 'blocked' }),
    report('fail', { ...before, driverId: 'cli' }),
  ];
  for (const invalid of cases) {
    const result = await observeCandidate(candidate, [guest], cache, async () => report('pass', evidence(guest)), async () => invalid);
    assert.ok('reasons' in result && result.reasons.length > 0, JSON.stringify(invalid));
  }
});
