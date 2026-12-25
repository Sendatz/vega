import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCliLanding, type CliLandingInput } from './cli-landing-admission.js';
import { claimLandingAttempt, findLandingAttempt } from './core/landing-attempt.js';
import { executeReviewedLanding, executeSafeLanding, type LandingExecutor, type SafeLandingInput } from './core/landing.js';
import { requiredCiReply } from './cli-required-ci-reader.test.fixture.js';
import { isLandingPrView } from './core/landing-view.test.fixture.js';
import { repositoryQueueFixture } from './core/required-ci.test.fixture.js';

const HEAD = 'a'.repeat(40);
const TRUNK = 'b'.repeat(40);
const TARGET = { prNumber: 42, headSha: HEAD };
const REQUESTED = { status: 'blocked', blocker: 'merge-requested' };

type After = 'open' | 'unreadable' | 'rejected' | 'merged';

function evidence(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'svega-landing-attempt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function landing(evidenceDir: string, after: After = 'open', ci: { prHead?: string; conclusion?: string } = {}) {
  const merges: string[][] = [];
  const executor: LandingExecutor = async (_command, args) => {
    const reply = (value: unknown) => ({ stdout: JSON.stringify(value) });
    if (args[0] === 'pr' && args[1] === 'merge') {
      merges.push([...args]);
      if (after === 'rejected') throw new Error('connection reset');
      return reply({});
    }
    if (isLandingPrView(args, 42, ['after', 'auto'])) {
      if (after === 'unreadable') throw new Error('read failed');
      const merged = after === 'merged';
      return reply({ headRefOid: HEAD, baseRefName: 'main', state: merged ? 'MERGED' : 'OPEN',
        mergedAt: merged ? '2026-12-24T00:00:00Z' : null, mergeCommit: merged ? { oid: 'd'.repeat(40) } : null });
    }
    const queue = repositoryQueueFixture(args, { repo: 'org/repo', branch: 'main', trunk: TRUNK, host: 'github.com' });
    if (queue !== undefined) return reply(queue);
    const read = requiredCiReply(args, { head: HEAD, trunk: TRUNK, unreadable: {}, ...ci });
    assert.equal(read.exitCode, 0, read.stderr);
    return read;
  };
  const input: SafeLandingInput = {
    repoRoot: '/fixture', prNumber: 42, mode: 'full', executor,
    impact: {
      action: 'merge', reasons: [], overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [],
      carriedByPatchId: false, evaluatedRefs: { head: HEAD, trunk: TRUNK },
    },
    claimAttempt: (target) => claimLandingAttempt(evidenceDir, target),
  };
  return { input, merges };
}

for (const after of ['open', 'unreadable', 'rejected', 'merged'] as const) {
  test(`a merge request that ends ${after} is not repeated in any mode`, async (t) => {
    const { input, merges } = landing(evidence(t), after);
    const first = await executeSafeLanding(input);
    assert.equal(first.status, after === 'merged' ? 'merged' : 'unconfirmed', first.reason);
    for (const change of [{}, { mergeCommit: true }, { mergeQueue: true }]) {
      assert.partialDeepStrictEqual(await executeSafeLanding({ ...input, ...change }), REQUESTED);
    }
    assert.partialDeepStrictEqual(await executeReviewedLanding(input, async () => true), REQUESTED);
    assert.equal(merges.length, 1);
  });
}

test('overlapping landings send one merge request', async (t) => {
  const { input, merges } = landing(evidence(t));
  const results = await Promise.all([
    executeSafeLanding(input), executeSafeLanding({ ...input, mergeQueue: true }), executeReviewedLanding(input, async () => true),
  ]);
  assert.equal(merges.length, 1);
  assert.equal(results.filter(({ status }) => status === 'blocked').length, 2);
});

test('dry runs and refused preflights keep the opportunity', async (t) => {
  const dir = evidence(t);
  const { input, merges } = landing(dir);
  assert.equal((await executeSafeLanding({ ...input, dryRun: true })).status, 'dry-run');
  assert.equal((await executeSafeLanding({ ...input, mode: 'stack' })).status, 'verified');
  assert.equal((await executeSafeLanding(input, async () => false)).status, 'blocked');
  assert.equal((await executeReviewedLanding(input, async () => false)).status, 'blocked');
  for (const remote of [{ conclusion: 'FAILURE' }, { prHead: 'c'.repeat(40) }]) {
    assert.equal((await executeSafeLanding(landing(dir, 'open', remote).input)).status, 'blocked');
  }
  assert.equal(existsSync(join(dir, 'landing-attempts')), false);
  await executeSafeLanding(input);
  assert.equal(merges.length, 1);
});

test('unattended admission carries the claim and a check does not use it', async (t) => {
  const dir = evidence(t);
  const { input, merges } = landing(dir);
  const risk = { tier: 'low', decision: 'auto-merge', reasons: [] } as const;
  const unattended: CliLandingInput = {
    ...input, action: 'merge', mergeQueue: false, riskAutoOnly: true, riskVerdict: risk, env: {},
    readCandidate: async () => ({
      valid: true, eligible: true, risk, candidateTreeSha: 'c'.repeat(40), confirmationDigest: 'd'.repeat(64),
    }),
  };
  assert.equal((await runCliLanding({ ...unattended, action: 'check' })).result, undefined);
  assert.equal(findLandingAttempt(dir, TARGET), undefined);
  assert.equal((await runCliLanding(unattended)).result?.status, 'unconfirmed');
  assert.partialDeepStrictEqual((await runCliLanding(unattended)).result, REQUESTED);
  assert.equal(merges.length, 1);
});

test('a claim covers one pull request and one normalized head', (t) => {
  const dir = evidence(t);
  assert.equal(claimLandingAttempt(dir, TARGET), undefined);
  assert.equal(claimLandingAttempt(dir, { ...TARGET, headSha: HEAD.toUpperCase() }), 'merge-requested');
  for (const other of [{ ...TARGET, prNumber: 43 }, { ...TARGET, headSha: 'c'.repeat(40) }, { ...TARGET, headSha: 'a'.repeat(64) }]) {
    assert.equal(findLandingAttempt(dir, other), undefined);
    assert.equal(claimLandingAttempt(dir, other), undefined);
  }
  for (const invalid of [{ ...TARGET, prNumber: 0 }, { ...TARGET, prNumber: Number.NaN }, { ...TARGET, headSha: 'a'.repeat(39) }]) {
    assert.equal(claimLandingAttempt(dir, invalid), 'merge-record-unavailable');
  }
});

test('an unavailable or redirected record store prevents the merge request', async (t) => {
  const file = evidence(t);
  writeFileSync(join(file, 'landing-attempts'), '');
  const redirected = evidence(t);
  const outside = evidence(t);
  symlinkSync(outside, join(redirected, 'landing-attempts'), 'junction');
  for (const dir of [file, redirected]) {
    const { input, merges } = landing(dir);
    assert.equal(findLandingAttempt(dir, TARGET), 'merge-record-unavailable');
    assert.partialDeepStrictEqual(await executeSafeLanding(input), { status: 'blocked', blocker: 'merge-record-unavailable' });
    assert.equal(merges.length, 0);
  }
  assert.deepEqual(readdirSync(outside), []);
});
