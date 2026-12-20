import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { checkReviewedCandidate } from './cli-features.js';
import { prepareLandingConfirmation } from './cli-landing-confirmation.js';
import { initEmptyMainGitRepo } from './cli-test-runner.test.fixture.js';
import { executeReviewedLanding, type EvaluatedTrunkImpact, type LandingExecutor } from './core/landing.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';

const HEAD = '2b240d5683fdb06e5a3198f8aeb6c77878389e58';
const TRUNK = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const DIGEST = 'd'.repeat(64);
const impact: EvaluatedTrunkImpact = {
  action: 'merge', reasons: ['Verified'], overlappingFiles: [], lockfileChangedOnBoth: false,
  callerFilesChanged: [], carriedByPatchId: false, evaluatedRefs: { head: HEAD, trunk: TRUNK },
};

type ReadValue = Pick<Awaited<ReturnType<typeof checkReviewedCandidate>>,
  'valid' | 'eligible' | 'risk' | 'candidateTreeSha' | 'confirmationDigest'>;
const eligible: ReadValue = {
  valid: true, eligible: true, risk: { tier: 'low', decision: 'auto-merge', reasons: [] },
  candidateTreeSha: TREE, confirmationDigest: DIGEST,
};
const target = { prNumber: 42, headSha: HEAD, trunkSha: TRUNK, mergeQueue: false } as const;

function writeLooseObject(root: string, type: 'tree' | 'commit', payload: Buffer): string {
  const raw = Buffer.concat([Buffer.from(`${type} ${payload.length}\0`, 'utf8'), payload]);
  const oid = createHash('sha1').update(raw).digest('hex');
  const dir = join(root, '.git', 'objects', oid.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, oid.slice(2)), deflateSync(raw));
  return oid;
}

function commitTree(root: string, tree: string, parents: readonly string[], message: string): string {
  const parentLines = parents.map((parent) => `parent ${parent}\n`).join('');
  const stamp = 'S Vega Test <svega@example.invalid> 1700000000 +0000';
  return writeLooseObject(
    root,
    'commit',
    Buffer.from(`tree ${tree}\n${parentLines}author ${stamp}\ncommitter ${stamp}\n\n${message}\n`, 'utf8'),
  );
}

async function queueFixture() {
  const root = await mkdtemp(join(tmpdir(), 'svega-landing-confirmation-'));
  initEmptyMainGitRepo(root, { name: 'S Vega Test', email: 'svega@example.invalid' });
  const tree = writeLooseObject(root, 'tree', Buffer.alloc(0));
  const trunk = commitTree(root, tree, [], 'trunk');
  writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), `${trunk}\n`);
  const group = commitTree(root, tree, [trunk], 'merge group');
  return { root, trunk, tree, group, close: () => rm(root, { recursive: true, force: true }) };
}

function setup(readCandidate: () => Promise<ReadValue>, overrides: Partial<Parameters<typeof prepareLandingConfirmation>[0]> = {}) {
  return prepareLandingConfirmation({ repoRoot: '/fixture', prNumber: 42, headSha: HEAD, trunkSha: TRUNK,
    mergeQueue: false, env: {}, readCandidate, ...overrides });
}

test('eligible direct candidate permits only the pinned target after a matching reread', async () => {
  let reads = 0;
  const confirm = await setup(async () => { reads += 1; return eligible; });
  assert.equal(reads, 1);
  assert.equal(await confirm(target), true);
  assert.equal(reads, 2);
});

test('preflight rejects invalid or missing eligibility and candidate data with a safe error', async () => {
  for (const value of [undefined, { ...eligible, valid: false }, { ...eligible, eligible: false },
    { ...eligible, valid: 'yes' }, { ...eligible, risk: { tier: 'medium', decision: 'human-review', reasons: [] } },
    { ...eligible, candidateTreeSha: '0'.repeat(40) }, { ...eligible, confirmationDigest: '0'.repeat(64) },
    { ...eligible, confirmationDigest: 'E'.repeat(64) }]) {
    await assert.rejects(setup(async () => value as ReadValue), { message: 'Reviewed candidate confirmation could not be prepared.' });
  }
  let reads = 0;
  await assert.rejects(setup(async () => { reads += 1; return eligible; }, { prNumber: 0 }),
    { message: 'Reviewed candidate confirmation could not be prepared.' });
  assert.equal(reads, 1);
});

test('changed target, candidate tree, policy risk, or digest refuses final confirmation', async () => {
  const changedTargets = [
    { ...target, prNumber: 43 }, { ...target, headSha: 'e'.repeat(40) }, { ...target, trunkSha: 'f'.repeat(40) },
    { ...target, mergeQueue: true },
  ];
  const confirm = await setup(async () => eligible);
  for (const changed of changedTargets) assert.equal(await confirm(changed), false);

  const changedCandidates: ReadValue[] = [
    { ...eligible, candidateTreeSha: 'e'.repeat(40) },
    { ...eligible, confirmationDigest: 'e'.repeat(64) },
    { ...eligible, risk: { tier: 'medium', decision: 'human-review', reasons: [] } },
  ];
  for (const changed of changedCandidates) {
    let reads = 0;
    const admission = await setup(async () => { reads += 1; return reads === 1 ? eligible : changed; });
    assert.equal(await admission(target), false);
  }
});

test('reused mutable read response is snapshotted before its later mutation', async () => {
  const shared = { ...eligible };
  let reads = 0;
  const confirm = await setup(async () => {
    reads += 1;
    if (reads === 2) shared.confirmationDigest = 'e'.repeat(64);
    return shared;
  });
  assert.equal(await confirm(target), false);
});

test('read exceptions are sanitized at preflight and refused at final confirmation', async () => {
  await assert.rejects(setup(async () => { throw new Error('secret'); }),
    { message: 'Reviewed candidate confirmation could not be prepared.' });
  let reads = 0;
  const confirm = await setup(async () => { reads += 1; if (reads === 2) throw new Error('secret'); return eligible; });
  assert.equal(await confirm(target), false);
});

test('queue confirmation checks real merge-group commits on both reads and pins event identity', async () => {
  const fixture = await queueFixture();
  try {
    const queued = { ...eligible, candidateTreeSha: fixture.tree };
    const env = { SVEGA_MERGE_GROUP_SHA: fixture.group, SVEGA_MERGE_GROUP_BASE_SHA: fixture.trunk };
    let reads = 0;
    const confirm = await setup(async () => { reads += 1; return queued; }, {
      repoRoot: fixture.root, trunkSha: fixture.trunk, mergeQueue: true, env,
    });
    assert.equal(await confirm({ prNumber: 42, headSha: HEAD, trunkSha: fixture.trunk, mergeQueue: true }), true);

    const otherGroup = commitTree(fixture.root, fixture.tree, [fixture.trunk], 'other queue event');
    env.SVEGA_MERGE_GROUP_SHA = otherGroup;
    assert.equal(await confirm({ prNumber: 42, headSha: HEAD, trunkSha: fixture.trunk, mergeQueue: true }), false);
    assert.equal(reads, 3);
    env.SVEGA_MERGE_GROUP_SHA = fixture.group;

    const staleParent = commitTree(fixture.root, fixture.tree, [fixture.group], 'stale parent');
    const stale = setup(async () => queued, { repoRoot: fixture.root, trunkSha: fixture.trunk, mergeQueue: true,
      env: { SVEGA_MERGE_GROUP_SHA: staleParent, SVEGA_MERGE_GROUP_BASE_SHA: fixture.trunk } });
    await assert.rejects(stale, { message: 'Reviewed candidate confirmation could not be prepared.' });
    assert.equal(reads, 3);
  } finally {
    await fixture.close();
  }
});

test('late confirmation refusal after CI creates zero landing writes', async () => {
  const fixture = await queueFixture();
  try {
    const calls: string[][] = [];
    let writes = 0;
    const executor: LandingExecutor = async (_command, args) => {
      calls.push([...args]);
      if (args[0] === 'repo') return { stdout: JSON.stringify({ defaultBranchRef: { name: 'main', target: { oid: fixture.trunk } }, nameWithOwner: 'owner/repo', url: 'https://github.com/owner/repo' }) };
      if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: HEAD, baseRefOid: fixture.trunk }) };
      if (args[0] === 'api') {
        const response = requiredCiFixture(args, { repo: 'owner/repo', branch: 'main', head: HEAD, trunk: fixture.trunk });
        if (response !== undefined) return { stdout: JSON.stringify(response) };
      }
      if (args[0] === 'pr' && args[1] === 'merge') { writes += 1; return { stdout: '' }; }
      throw new Error(`unexpected call ${args.join(' ')}`);
    };
    const env = { SVEGA_MERGE_GROUP_SHA: fixture.group, SVEGA_MERGE_GROUP_BASE_SHA: fixture.trunk };
    const confirm = await setup(async () => ({ ...eligible, candidateTreeSha: fixture.tree }), {
      repoRoot: fixture.root, trunkSha: fixture.trunk, mergeQueue: true, env,
    });
    const otherGroup = commitTree(fixture.root, fixture.tree, [fixture.trunk], 'changed queue event');
    const queuedImpact: EvaluatedTrunkImpact = { ...impact, evaluatedRefs: { head: HEAD, trunk: fixture.trunk } };
    let admissionCalls = 0;
    const refused = async (value: Parameters<typeof confirm>[0]) => {
      admissionCalls += 1;
      env.SVEGA_MERGE_GROUP_SHA = otherGroup;
      return confirm(value);
    };
    const result = await executeReviewedLanding({ repoRoot: fixture.root, prNumber: 42, mode: 'full', impact: queuedImpact,
      executor, mergeQueue: true }, refused);
    assert.equal(result.status, 'blocked');
    assert.equal(admissionCalls, 1);
    assert.equal(calls.some((args) => args[0] === 'api'), true);
    assert.equal(calls.some((args) => args[0] === 'pr' && args[1] === 'merge'), false);
    assert.equal(writes, 0);
  } finally {
    await fixture.close();
  }
});
