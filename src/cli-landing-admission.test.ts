import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { runCliLanding, type CliLandingInput } from './cli-landing-admission.js';
import { checkReviewedCandidate } from './cli-features.js';
import { initEmptyMainGitRepo } from './cli-test-runner.test.fixture.js';
import { ensureDir, resolveCacheRoot } from './core/cache.js';
import { candidateVerdict } from './core/candidate-verdict.js';
import type { EvaluatedTrunkImpact, LandingExecutor } from './core/landing.js';
import { isLandingPrView, isLandingRepoView } from './core/landing-view.test.fixture.js';
import type { RequiredCheckList } from './core/required-ci.js';
import { repositoryQueueFixture, requiredCiFixture } from './core/required-ci.test.fixture.js';
import type { LandingRiskVerdict } from './core/risk-policy.js';
import { computeConfigHash } from './core/trust.js';
import type { VerdictRecord } from './types.js';

const HEAD = '2b240d5683fdb06e5a3198f8aeb6c77878389e58';
const TRUNK = 'b'.repeat(40);
const MERGED = 'd'.repeat(40);
const TREE = 'c'.repeat(40);
const DIGEST = 'd'.repeat(64);
const APP = 'owner/repo';

type ReadValue = Pick<Awaited<ReturnType<typeof checkReviewedCandidate>>,
  'valid' | 'eligible' | 'risk' | 'candidateTreeSha' | 'confirmationDigest'>;

const eligible: ReadValue = {
  valid: true,
  eligible: true,
  risk: { tier: 'low', decision: 'auto-merge', reasons: [] },
  candidateTreeSha: TREE,
  confirmationDigest: DIGEST,
};

const impact: EvaluatedTrunkImpact = {
  action: 'merge',
  reasons: ['Verified'],
  overlappingFiles: [],
  lockfileChangedOnBoth: false,
  callerFilesChanged: [],
  carriedByPatchId: false,
  evaluatedRefs: { head: HEAD, trunk: TRUNK },
};

const lowRisk: LandingRiskVerdict = {
  tier: 'low',
  decision: 'auto-merge',
  reasons: ['change is within auto-merge limits'],
};

const requiredChecks: RequiredCheckList = { kind: 'names', names: ['unit'] };
const greenRollup = [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }];

function fakeGitHub(trunk = TRUNK) {
  const calls: string[][] = [];
  let writes = 0;
  const executor: LandingExecutor = async (command, args) => {
    assert.equal(command, 'gh');
    calls.push([...args]);
    const requiredCi = requiredCiFixture(args, { repo: APP, branch: 'main', head: HEAD, trunk });
    if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
    const repositoryQueue = repositoryQueueFixture(args, { repo: APP, branch: 'main', trunk });
    if (repositoryQueue !== undefined) return { stdout: JSON.stringify(repositoryQueue) };
    if (isLandingRepoView(args)) {
      return { stdout: JSON.stringify({
        defaultBranchRef: { name: 'main', target: { oid: trunk } },
        nameWithOwner: APP,
      }) };
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      writes += 1;
      return { stdout: '' };
    }
    if (isLandingPrView(args, 42, ['before', 'rollup', 'after', 'auto'])) {
      return { stdout: JSON.stringify({
        state: writes > 0 ? 'MERGED' : 'OPEN',
        mergedAt: writes > 0 ? '2026-12-15T00:00:00Z' : null,
        baseRefName: 'main',
        headRefOid: HEAD,
        baseRefOid: trunk,
        mergeCommit: writes > 0 ? { oid: MERGED } : null,
        statusCheckRollup: greenRollup,
      }) };
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { calls, executor, writes: () => writes };
}

interface InputOptions {
  readonly action?: CliLandingInput['action'];
  readonly mergeQueue?: boolean;
  readonly riskAutoOnly?: boolean;
  readonly riskVerdict?: LandingRiskVerdict;
  readonly mode?: CliLandingInput['mode'];
  readonly impact?: EvaluatedTrunkImpact;
  readonly dryRun?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly readCandidate?: CliLandingInput['readCandidate'];
  readonly repoRoot?: string;
  readonly requiredChecks?: RequiredCheckList;
}

function inputFor(executor: LandingExecutor, options: InputOptions = {}): CliLandingInput {
  return {
    repoRoot: options.repoRoot ?? '/fixture',
    prNumber: 42,
    mode: options.mode ?? 'full',
    impact: options.impact ?? impact,
    executor,
    ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
    mergeQueue: options.mergeQueue ?? false,
    riskAutoOnly: options.riskAutoOnly ?? false,
    ...(options.riskVerdict === undefined ? {} : { riskVerdict: options.riskVerdict }),
    ...(options.requiredChecks === undefined ? {} : { requiredChecks: options.requiredChecks }),
    action: options.action ?? 'merge',
    env: options.env ?? {},
    readCandidate: options.readCandidate ?? (async () => eligible),
  };
}

function unusedExecutor(calls: () => void): LandingExecutor {
  return async () => {
    calls();
    throw new Error('unexpected host use');
  };
}

function writeLooseObject(root: string, type: 'tree' | 'commit', payload: Buffer): string {
  const raw = Buffer.concat([Buffer.from(`${type} ${payload.length}\0`, 'utf8'), payload]);
  const oid = createHash('sha1').update(raw).digest('hex');
  const dir = join(root, '.git', 'objects', oid.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, oid.slice(2)), deflateSync(raw));
  return oid;
}

function writeCommitTree(root: string, tree: string, parents: readonly string[], message: string): string {
  const parentLines = parents.map((parent) => `parent ${parent}\n`).join('');
  const stamp = 'S Vega Test <svega@example.invalid> 1700000000 +0000';
  return writeLooseObject(
    root,
    'commit',
    Buffer.from(`tree ${tree}\n${parentLines}author ${stamp}\ncommitter ${stamp}\n\n${message}\n`, 'utf8'),
  );
}

async function queueFixture(t: test.TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'cli-landing-admission-queue-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  initEmptyMainGitRepo(root, { name: 'S Vega Test', email: 'svega@example.invalid' });
  const tree = writeLooseObject(root, 'tree', Buffer.alloc(0));
  const trunk = writeCommitTree(root, tree, [], 'trunk');
  writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), `${trunk}\n`);
  const group = writeCommitTree(root, tree, [trunk], 'queue group');
  const invalidGroup = writeCommitTree(root, tree, [], 'queue group without the trunk parent');
  return { root, trunk, tree, group, invalidGroup };
}

test('manual check returns the impact object untouched and never reads a candidate', async () => {
  let hostCalls = 0;
  let reads = 0;
  const outcome = await runCliLanding(inputFor(unusedExecutor(() => { hostCalls += 1; }), {
    action: 'check',
    readCandidate: async () => {
      reads += 1;
      return eligible;
    },
  }));
  assert.strictEqual(outcome.impact, impact);
  assert.equal('result' in outcome, false);
  assert.equal(reads, 0);
  assert.equal(hostCalls, 0);
});

test('manual merge delegates to the manual landing path without candidate reads', async () => {
  const github = fakeGitHub();
  let reads = 0;
  const outcome = await runCliLanding(inputFor(github.executor, {
    readCandidate: async () => {
      reads += 1;
      return eligible;
    },
  }));
  assert.strictEqual(outcome.impact, impact);
  assert.equal(outcome.result?.status, 'merged', outcome.result?.reason);
  assert.equal(reads, 0);
  assert.equal(github.writes(), 1);
  const mergeCall = github.calls.find((args) => args[0] === 'pr' && args[1] === 'merge');
  assert.deepEqual(mergeCall, ['pr', 'merge', '42', '--squash', '--match-head-commit', HEAD]);
});

test('unattended check prepares the candidate but never executes or returns a landing result', async () => {
  let hostCalls = 0;
  let reads = 0;
  const outcome = await runCliLanding(inputFor(unusedExecutor(() => { hostCalls += 1; }), {
    action: 'check',
    riskAutoOnly: true,
    riskVerdict: lowRisk,
    readCandidate: async () => {
      reads += 1;
      return eligible;
    },
  }));
  assert.deepEqual(outcome.impact, impact);
  assert.equal('result' in outcome, false);
  assert.equal(reads, 1);
  assert.equal(hostCalls, 0);
});

test('unattended dry run prepares the candidate and makes no host or write call', async () => {
  let hostCalls = 0;
  let reads = 0;
  const outcome = await runCliLanding(inputFor(unusedExecutor(() => { hostCalls += 1; }), {
    dryRun: true,
    riskAutoOnly: true,
    riskVerdict: lowRisk,
    readCandidate: async () => {
      reads += 1;
      return eligible;
    },
  }));
  assert.deepEqual(outcome.impact, impact);
  assert.equal(outcome.result?.status, 'dry-run', outcome.result?.reason);
  assert.equal(reads, 1);
  assert.equal(hostCalls, 0);
});

test('unattended stack mode is refused before candidate or host use', async () => {
  let hostCalls = 0;
  let reads = 0;
  const outcome = await runCliLanding(inputFor(unusedExecutor(() => { hostCalls += 1; }), {
    mode: 'stack',
    mergeQueue: true,
    readCandidate: async () => {
      reads += 1;
      return eligible;
    },
  }));
  assert.equal(outcome.impact.action, 'blocked-no-verdict');
  assert.equal(outcome.result?.status, 'blocked');
  assert.equal(outcome.impact.reasons.includes('Verified'), true);
  assert.equal(reads, 0);
  assert.equal(hostCalls, 0);
});

test('malformed flags and actions are refused instead of defaulting to manual or merge', async () => {
  let hostCalls = 0;
  let reads = 0;
  const executor = unusedExecutor(() => { hostCalls += 1; });
  const base = inputFor(executor, {
    readCandidate: async () => {
      reads += 1;
      return eligible;
    },
  });
  const malformed: readonly CliLandingInput[] = [
    { ...base, mergeQueue: undefined as unknown as boolean },
    { ...base, riskAutoOnly: 'yes' as unknown as boolean },
    { ...base, action: 'land' as unknown as CliLandingInput['action'] },
  ];
  for (const input of malformed) {
    const outcome = await runCliLanding(input);
    assert.equal(outcome.impact.action, 'blocked-no-verdict');
    assert.equal(outcome.result?.status, 'blocked');
  }
  assert.equal(reads, 0);
  assert.equal(hostCalls, 0);
});

test('unattended non-merge impact keeps its original action and reasons', async () => {
  let reads = 0;
  let hostCalls = 0;
  const reason = 'Trunk and PR both changed: src/shared.ts.';
  const nonMerge: EvaluatedTrunkImpact = {
    action: 'check-merge-result',
    reasons: [reason],
    overlappingFiles: ['src/shared.ts'],
    lockfileChangedOnBoth: false,
    callerFilesChanged: [],
    carriedByPatchId: false,
  };
  const outcome = await runCliLanding(inputFor(unusedExecutor(() => { hostCalls += 1; }), {
    impact: nonMerge,
    mergeQueue: true,
    readCandidate: async () => {
      reads += 1;
      return eligible;
    },
  }));
  assert.equal(outcome.impact.action, 'check-merge-result');
  assert.equal(outcome.impact.reasons.includes(reason), true);
  assert.equal(outcome.result?.status, 'blocked');
  assert.equal(reads, 0);
  assert.equal(hostCalls, 0);
});

test('unattended merge impact without evaluated pins is refused before candidate or host use', async () => {
  let reads = 0;
  let hostCalls = 0;
  const unpinned: EvaluatedTrunkImpact = {
    action: 'merge',
    reasons: ['Verified'],
    overlappingFiles: [],
    lockfileChangedOnBoth: false,
    callerFilesChanged: [],
    carriedByPatchId: false,
  };
  const outcome = await runCliLanding(inputFor(unusedExecutor(() => { hostCalls += 1; }), {
    impact: unpinned,
    mergeQueue: true,
    readCandidate: async () => {
      reads += 1;
      return eligible;
    },
  }));
  assert.equal(outcome.impact.action, 'blocked-no-verdict');
  assert.equal(outcome.result?.status, 'blocked');
  assert.equal(reads, 0);
  assert.equal(hostCalls, 0);
});

test('--risk-auto without an explicit low auto-merge verdict is refused before candidate or host use', async () => {
  const refused: readonly (LandingRiskVerdict | undefined)[] = [
    undefined,
    { tier: 'medium', decision: 'human-review', reasons: ['needs review'] },
    { tier: 'low', decision: 'human-review', reasons: ['needs review'] },
    { tier: 'high', decision: 'auto-merge', reasons: ['inconsistent verdict'] },
  ];
  for (const riskVerdict of refused) {
    let reads = 0;
    let hostCalls = 0;
    const outcome = await runCliLanding(inputFor(unusedExecutor(() => { hostCalls += 1; }), {
      riskAutoOnly: true,
      ...(riskVerdict === undefined ? {} : { riskVerdict }),
      readCandidate: async () => {
        reads += 1;
        return eligible;
      },
    }));
    assert.equal(outcome.impact.action, 'blocked-no-verdict');
    assert.equal(outcome.result?.status, 'blocked');
    assert.equal(reads, 0);
    assert.equal(hostCalls, 0);
  }
});

test('partial candidate approval is not enough for an unattended check', async () => {
  const partials: readonly ReadValue[] = [
    { ...eligible, valid: false },
    { ...eligible, eligible: false },
    { ...eligible, risk: { tier: 'medium', decision: 'human-review', reasons: ['needs review'] } },
    { ...eligible, candidateTreeSha: '0'.repeat(40) },
  ];
  for (const candidate of partials) {
    let reads = 0;
    let hostCalls = 0;
    const outcome = await runCliLanding(inputFor(unusedExecutor(() => { hostCalls += 1; }), {
      action: 'check',
      mergeQueue: true,
      readCandidate: async () => {
        reads += 1;
        return candidate;
      },
    }));
    assert.equal(outcome.impact.action, 'blocked-no-verdict');
    assert.equal('result' in outcome, false);
    assert.equal(outcome.impact.reasons.includes('Verified'), true);
    assert.equal(reads, 1);
    assert.equal(hostCalls, 0);
  }
});

test('candidate preparation failures are sanitized in the blocked impact and merge result', async () => {
  let reads = 0;
  let hostCalls = 0;
  const outcome = await runCliLanding(inputFor(unusedExecutor(() => { hostCalls += 1; }), {
    mergeQueue: true,
    readCandidate: async () => {
      reads += 1;
      throw new Error('secret candidate detail');
    },
  }));
  assert.equal(outcome.impact.action, 'blocked-no-verdict');
  assert.equal(outcome.result?.status, 'blocked');
  assert.equal(outcome.impact.reasons.includes('Verified'), true);
  assert.equal(outcome.impact.reasons.join(' ').includes('secret candidate detail'), false);
  assert.equal(outcome.result?.reason.includes('secret candidate detail'), false);
  assert.equal(reads, 1);
  assert.equal(hostCalls, 0);
});

test('queue-only admission rejects an invalid merge group before host use', async (t) => {
  const fixture = await queueFixture(t);
  let reads = 0;
  let hostCalls = 0;
  const queuedImpact: EvaluatedTrunkImpact = {
    ...impact,
    evaluatedRefs: { head: HEAD, trunk: fixture.trunk },
  };
  const outcome = await runCliLanding(inputFor(unusedExecutor(() => { hostCalls += 1; }), {
    repoRoot: fixture.root,
    impact: queuedImpact,
    action: 'check',
    mergeQueue: true,
    env: {
      SVEGA_MERGE_GROUP_SHA: fixture.invalidGroup,
      SVEGA_MERGE_GROUP_BASE_SHA: fixture.trunk,
    },
    readCandidate: async () => {
      reads += 1;
      return { ...eligible, candidateTreeSha: fixture.tree };
    },
  }));
  assert.equal(outcome.impact.action, 'blocked-no-verdict');
  assert.equal('result' in outcome, false);
  assert.equal(outcome.impact.reasons.includes('Verified'), true);
  assert.equal(reads, 1);
  assert.equal(hostCalls, 0);
});

test('an async candidate change before the write blocks the merge and the impact', async () => {
  const github = fakeGitHub();
  let reads = 0;
  const outcome = await runCliLanding(inputFor(github.executor, {
    riskAutoOnly: true,
    riskVerdict: lowRisk,
    requiredChecks,
    readCandidate: async () => {
      reads += 1;
      return reads === 1 ? eligible : { ...eligible, confirmationDigest: 'e'.repeat(64) };
    },
  }));
  assert.equal(outcome.result?.status, 'blocked');
  assert.equal(outcome.impact.action, 'blocked-no-verdict');
  assert.equal(outcome.impact.reasons.includes('Verified'), true);
  assert.equal(reads, 2);
  assert.equal(github.writes(), 0);
});

test('flags pins risk and required checks are captured before unattended awaits', async () => {
  const github = fakeGitHub();
  const refs: { head: string; trunk: string } = { head: HEAD, trunk: TRUNK };
  const mutableImpact: EvaluatedTrunkImpact = { ...impact, evaluatedRefs: refs };
  const mutableRisk = { tier: 'low' as const, decision: 'auto-merge' as 'auto-merge' | 'human-review', reasons: ['within limits'] };
  const names: [string, ...string[]] = ['unit'];
  const checks: RequiredCheckList = { kind: 'names', names };
  const input = inputFor(github.executor, {
    impact: mutableImpact,
    riskAutoOnly: true,
    riskVerdict: mutableRisk,
    requiredChecks: checks,
  });
  const mutableInput = input as { mergeQueue: boolean; action: CliLandingInput['action'] };
  const pending = runCliLanding(input);
  mutableInput.mergeQueue = true;
  mutableInput.action = 'check';
  refs.head = 'c'.repeat(40);
  refs.trunk = 'e'.repeat(40);
  mutableRisk.decision = 'human-review';
  names[0] = 'missing required check';
  const outcome = await pending;
  assert.equal(outcome.result?.status, 'merged', outcome.result?.reason);
  const mergeCall = github.calls.find((args) => args[0] === 'pr' && args[1] === 'merge');
  assert.deepEqual(mergeCall, ['pr', 'merge', '42', '--squash', '--match-head-commit', HEAD]);
});

test('positive direct unattended merge prepares at the evaluated refs and writes once after confirmation', async () => {
  const github = fakeGitHub();
  const events: string[] = [];
  let reads = 0;
  const executor: LandingExecutor = async (command, args, options) => {
    events.push(args[0] === 'pr' && args[1] === 'merge' ? 'write' : 'host');
    return github.executor(command, args, options);
  };
  const outcome = await runCliLanding(inputFor(executor, {
    riskAutoOnly: true,
    riskVerdict: lowRisk,
    requiredChecks,
    readCandidate: async () => {
      reads += 1;
      events.push('candidate');
      return eligible;
    },
  }));
  assert.deepEqual(outcome.impact, impact);
  assert.equal(outcome.result?.status, 'merged', outcome.result?.reason);
  assert.equal(reads, 3);
  assert.equal(github.writes(), 1);
  const writeIndex = events.indexOf('write');
  assert.equal(events[0], 'candidate');
  assert.ok(writeIndex > 0);
  assert.equal(events.slice(0, writeIndex).filter((event) => event === 'candidate').length, 3);
  const mergeCall = github.calls.find((args) => args[0] === 'pr' && args[1] === 'merge');
  assert.deepEqual(mergeCall, ['pr', 'merge', '42', '--squash', '--match-head-commit', HEAD]);
  assert.equal(github.calls.some((args) => args.join(' ') === 'pr view 42 --json state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup'), true);
});

function review(decision: VerdictRecord['decision']): VerdictRecord {
  return {
    prRef: '42', headSha: HEAD, baseSha: TRUNK, patchId: 'patch', ownerId: 'builder', verifierId: 'reviewer', decision,
    summary: 'Reviewed', liveEvidence: ['observed'], gateSummary: 'ok', gateLoosening: [], recordedAt: '2026-01-02T00:00:00.000Z',
  };
}

for (const mergeQueue of [false, true]) {
  for (const [name, late, writes] of [
    ['a fail verdict is recorded', 'fail', 0], ['the review is withdrawn', undefined, 0], ['the review stays the same', 'pass', 1],
  ] as const) {
    test(`${mergeQueue ? 'queued' : 'direct'} landing sends ${writes === 0 ? 'no merge' : 'one merge'} when ${name} during the last remote read`, async (t) => {
      const queue = await queueFixture(t);
      const github = fakeGitHub(queue.trunk);
      let ledger: readonly VerdictRecord[] = [review('pass')];
      let reads = 0;
      let lateReads = 0;
      const executor: LandingExecutor = async (...call) => {
        const response = await github.executor(...call);
        const [, args] = call;
        if (reads === 2 && github.writes() === 0 && args[0] === 'pr' && args[1] === 'view') {
          lateReads += 1;
          ledger = late === undefined ? [] : [review(late)];
        }
        return response;
      };
      const outcome = await runCliLanding(inputFor(executor, {
        repoRoot: queue.root, mergeQueue, riskAutoOnly: true, riskVerdict: lowRisk,
        impact: { ...impact, evaluatedRefs: { head: HEAD, trunk: queue.trunk } },
        env: { SVEGA_MERGE_GROUP_SHA: queue.group, SVEGA_MERGE_GROUP_BASE_SHA: queue.trunk },
        readCandidate: async () => {
          reads += 1;
          const record = candidateVerdict(ledger, [], 42, HEAD);
          if (record?.decision !== 'pass') throw new Error('secret review detail');
          return { ...eligible, candidateTreeSha: queue.tree, confirmationDigest: computeConfigHash(record) };
        },
      }));
      assert.deepEqual({ reads, lateReads, writes: github.writes() }, { reads: 3, lateReads: 1, writes }, outcome.result?.reason);
      assert.equal(outcome.result?.status, writes === 0 ? 'blocked' : 'merged');
      assert.equal(outcome.impact.action, writes === 0 ? 'blocked-no-verdict' : 'merge');
      assert.equal(JSON.stringify(outcome).includes('secret'), false);
    });
  }
}
