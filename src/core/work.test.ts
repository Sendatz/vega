import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { acquireLock, releaseLock } from './lock.js';
import {
  allocateWorkId,
  applyGate,
  applyLanding,
  applyRepro,
  applyVerdict,
  claimActiveRun,
  clearStaleActiveRun,
  computeWorkMetrics,
  createWork,
  defaultWorkStorePath,
  formatTaskDisplayId,
  formatTaskStageLabel,
  formatWorkNextText,
  formatWorkStatusText,
  loadWorkStore,
  markLandingPending,
  nextAction,
  reconcile,
  resolveWorkItem,
  stopWork,
  stuckFindings,
  updateWorkStore,
  verifierKickoff,
} from './work.js';
import type { GateOutcome, ReproRun } from './work.js';
import type { RequiredCiVerdict } from './required-ci.js';
import type {
  GateProof,
  ReproProof,
  TestExecutionEvidence,
  WorkBinding,
  WorkItem,
  WorkLanding,
  WorkObservation,
  WorkVerdictRef,
} from '../types.js';

type IsExact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type AssertExact<A, B> = IsExact<A, B> extends true ? true : never;

const typeProofs: readonly [
  AssertExact<Extract<WorkItem, { stage: 'merged' }>['landing'], WorkLanding>,
  AssertExact<Extract<WorkItem, { stage: 'in-progress'; kind: 'bug' }>['repro'], ReproProof>,
  AssertExact<Extract<WorkItem, { stage: 'checks-passed'; kind: 'bug' }>['repro'], ReproProof>,
  AssertExact<Extract<WorkItem, { stage: 'review-passed' }>['gate'], GateProof>,
  AssertExact<Extract<WorkItem, { stage: 'review-passed' }>['verdict'], WorkVerdictRef>,
  AssertExact<Extract<WorkItem, { stage: 'base-result-recorded' }>['kind'], 'bug'>,
  AssertExact<'repro' extends keyof Extract<WorkItem, { stage: 'created'; kind: 'bug' }> ? true : false, false>,
] = [true, true, true, true, true, true, true];
void typeProofs;

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T01:00:00.000Z';
const T2 = '2026-01-01T02:00:00.000Z';
const T3 = '2026-01-01T03:00:00.000Z';
const T4 = '2026-01-01T04:00:00.000Z';
const T5 = '2026-01-01T05:00:00.000Z';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const HEAD2_SHA = 'c'.repeat(40);
const TREE_SHA = 'd'.repeat(40);
const PATCH_ID = 'e'.repeat(40);
const MERGE_SHA = 'f'.repeat(40);

const BINDING: WorkBinding = {
  ownership: 'vega',
  worktreeRoot: '/tmp/work-w1',
  branch: 'svega/work-w1',
  baseRef: 'refs/heads/main',
  baseSha: BASE_SHA,
};

const FAILING_REPRO_RUN: ReproRun = {
  command: ['node', '-e', 'process.exit(3)'],
  exitCode: 3,
  timedOut: false,
  stdoutDigest: '1'.repeat(64),
  stderrDigest: '2'.repeat(64),
  baseSha: BASE_SHA,
  isolated: false,
  durationMs: 25,
};

const PASSING_REPRO_RUN: ReproRun = {
  ...FAILING_REPRO_RUN,
  exitCode: 0,
};

const GATE_PROOF: GateProof = {
  headSha: HEAD_SHA,
  treeSha: TREE_SHA,
  baseSha: BASE_SHA,
  policyHash: '3'.repeat(64),
  summary: 'tsc:pass, repro:pass',
  checks: [{ tool: 'tsc', status: 'pass' }, { tool: 'suppression', status: 'pass' }],
  reproRerun: { exitCode: 0, stdoutDigest: '4'.repeat(64), stderrDigest: '5'.repeat(64) },
  ranAt: T2,
};

const PASS_GATE: GateOutcome = { passed: true, proof: GATE_PROOF };
const FAIL_GATE: GateOutcome = {
  passed: false,
  failure: { headSha: HEAD_SHA, failing: ['tsc: 1 blocking finding'], ranAt: T2 },
  reason: 'tsc failed',
};

const LANDING: WorkLanding = {
  prNumber: 42,
  mode: 'full',
  source: 'github',
  mergeCommitSha: MERGE_SHA,
  mergedAt: T5,
};

const OFFLINE_EMPTY: WorkObservation = {
  worktreeExists: true,
  branchHeadSha: BASE_SHA,
  clean: true,
  remote: { available: false, reason: 'gh not found' },
};

function makeItemsByStage() {
  const framedBug = createWork({ title: 'Fix crash', kind: 'bug', ownerId: 'ana', binding: BINDING, contract: 'no crash' }, 'task-1', T0);
  const framedChange = createWork({ title: 'Add flag', kind: 'change', ownerId: 'ana', binding: BINDING, contract: 'prints flag' }, 'task-2', T0);
  const reproBug = applyRepro(framedBug, FAILING_REPRO_RUN, false, T1);
  const buildingBug = reconcile(reproBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, T2).item;
  const buildingChange = reconcile(framedChange, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, T2).item;
  const gatedBug = applyGate(buildingBug, PASS_GATE, T3);
  const gatedChange = applyGate(buildingChange, PASS_GATE, T3);
  const verifiedBug = applyVerdict(gatedBug, {
    decision: 'pass', prRef: 'work:task-1', verifierId: 'ben', headSha: HEAD_SHA, patchId: PATCH_ID, recordedAt: T4,
  }, T4);
  const verifiedChange = applyVerdict(gatedChange, {
    decision: 'pass-notes', prRef: 'work:task-2', verifierId: 'ben', headSha: HEAD_SHA, patchId: PATCH_ID, recordedAt: T4,
  }, T4);
  const mergedBug = applyLanding(verifiedBug, LANDING, T5);
  const stoppedBug = stopWork(framedBug, 'cannot-reproduce', 'cannot reproduce', T1);
  return {
    framedBug,
    framedChange,
    reproBug,
    buildingBug,
    buildingChange,
    gatedBug,
    gatedChange,
    verifiedBug,
    verifiedChange,
    mergedBug,
    stoppedBug,
  };
}

test('exhaustive transition matrix: every legal pair succeeds and every illegal pair throws without mutating store', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'svega-work-matrix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = defaultWorkStorePath(dir);
  const samples = makeItemsByStage();

  type SampleKey = keyof typeof samples;
  const allKeys = Object.keys(samples) as SampleKey[];

  const operations: readonly {
    readonly name: string;
    readonly legalOn: ReadonlySet<SampleKey>;
    readonly run: (item: WorkItem) => WorkItem;
  }[] = [
    {
      name: 'applyRepro(fail, allowPass=false)',
      legalOn: new Set<SampleKey>(['framedBug']),
      run: (item) => applyRepro(item, FAILING_REPRO_RUN, false, T5),
    },
    {
      name: 'applyRepro(pass, allowPass=true)',
      legalOn: new Set<SampleKey>(['framedBug', 'framedChange']),
      run: (item) => applyRepro(item, PASSING_REPRO_RUN, true, T5),
    },
    {
      name: 'applyGate(pass)',
      legalOn: new Set<SampleKey>(['buildingBug', 'buildingChange', 'gatedBug', 'gatedChange']),
      run: (item) => applyGate(item, PASS_GATE, T5),
    },
    {
      name: 'applyGate(fail)',
      legalOn: new Set<SampleKey>(['buildingBug', 'buildingChange', 'gatedBug', 'gatedChange']),
      run: (item) => applyGate(item, FAIL_GATE, T5),
    },
    {
      name: 'applyVerdict(pass)',
      legalOn: new Set<SampleKey>(['gatedBug', 'gatedChange']),
      run: (item) => applyVerdict(item, {
        decision: 'pass', prRef: 'work:test', verifierId: 'ben', headSha: HEAD_SHA, patchId: PATCH_ID, recordedAt: T5,
      }, T5),
    },
    {
      name: 'applyVerdict(fail)',
      legalOn: new Set<SampleKey>(['gatedBug', 'gatedChange']),
      run: (item) => applyVerdict(item, { decision: 'fail', verifierId: 'ben', summary: 'broken' }, T5),
    },
    {
      name: 'applyLanding',
      legalOn: new Set<SampleKey>(['verifiedBug', 'verifiedChange']),
      run: (item) => applyLanding(item, LANDING, T5),
    },
    {
      name: 'markLandingPending',
      legalOn: new Set<SampleKey>(['verifiedBug', 'verifiedChange']),
      run: (item) => markLandingPending(item, 'queued', T5),
    },
    {
      name: 'stopWork',
      legalOn: new Set<SampleKey>([
        'framedBug', 'framedChange', 'reproBug', 'buildingBug', 'buildingChange',
        'gatedBug', 'gatedChange', 'verifiedBug', 'verifiedChange',
      ]),
      run: (item) => stopWork(item, 'user-requested-stop', 'holding', T5),
    },
  ];

  for (const key of allKeys) {
    const item = samples[key];
    await updateWorkStore(storePath, (store) => ({
      store: { ...store, updatedAt: T0, items: [item] },
      result: undefined,
    }));
    const bytesBefore = readFileSync(storePath);

    for (const op of operations) {
      if (op.legalOn.has(key)) {
        const next = op.run(item);
        assert.equal(next.id, item.id, `${op.name} on ${key} should preserve id`);
      } else {
        await assert.rejects(
          () => updateWorkStore(storePath, (store) => {
            const first = store.items[0];
            assert.ok(first !== undefined);
            const next = op.run(first);
            return { store: { ...store, items: [next] }, result: next };
          }),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.ok(error.message.includes(item.id), `Error "${error.message}" should mention ${item.id}`);
            return true;
          },
          `Expected ${op.name} to throw on ${key}`,
        );
        const bytesAfter = readFileSync(storePath);
        assert.deepEqual(bytesAfter, bytesBefore, `Store file mutated after illegal ${op.name} on ${key}`);
      }
    }
  }
});

test('applyRepro handles exit 0, --accept-passing-base, exit 126/127, timeout, signal, and change characterization', () => {
  const bug = createWork({ title: 'Bug', kind: 'bug', ownerId: 'ana', binding: BINDING }, 'task-1', T0);
  const noProof = applyRepro(bug, PASSING_REPRO_RUN, false, T1);
  assert.equal(noProof.stage, 'created');
  assert.equal(noProof.reproAttempts, 1);

  const weak = applyRepro(noProof, PASSING_REPRO_RUN, true, T2);
  assert.equal(weak.stage, 'base-result-recorded');
  assert.equal(weak.repro.expectation, 'pass');
  assert.equal(weak.reproAttempts, 2);
  assert.equal(formatTaskStageLabel(weak), 'Command passed on base');

  const failing = applyRepro(bug, FAILING_REPRO_RUN, false, T2);
  assert.equal(failing.stage, 'base-result-recorded');
  assert.equal(formatTaskStageLabel(failing), 'Bug reproduced');

  assert.throws(() => applyRepro(bug, { ...FAILING_REPRO_RUN, exitCode: 127 }, false, T1), /exit 127/);
  assert.throws(() => applyRepro(bug, { ...FAILING_REPRO_RUN, exitCode: 126 }, false, T1), /exit 126/);
  assert.throws(() => applyRepro(bug, { ...FAILING_REPRO_RUN, timedOut: true, exitCode: null }, false, T1), /timed out/);
  assert.throws(() => applyRepro(bug, { ...FAILING_REPRO_RUN, signal: 'SIGKILL', exitCode: null }, false, T1), /SIGKILL/);

  const change = createWork({ title: 'Feature', kind: 'change', ownerId: 'ana', binding: BINDING }, 'task-2', T0);
  const characterized = applyRepro(change, PASSING_REPRO_RUN, true, T1);
  assert.equal(characterized.stage, 'created');
  assert.equal(characterized.kind, 'change');
  assert.equal(characterized.repro?.expectation, 'pass');
});

test('applyVerdict rejects same owner and stops item on third failure with retry-limit-reached', () => {
  const { gatedBug } = makeItemsByStage();
  assert.throws(
    () => applyVerdict(gatedBug, {
      decision: 'pass', prRef: 'work:task-1', verifierId: 'ana', headSha: HEAD_SHA, patchId: PATCH_ID, recordedAt: T4,
    }, T4),
    /Reviewer must differ from the owner \(ana\)/,
  );

  let current: WorkItem = gatedBug;
  for (let round = 1; round <= 2; round++) {
    current = applyVerdict(current, { decision: 'fail', verifierId: 'ben', summary: `issue ${round}` }, T4);
    assert.equal(current.stage, 'in-progress');
    assert.equal(current.failedVerdicts, round);
    assert.equal(current.lastVerdict?.summary, `issue ${round}`);
    current = applyGate(current, PASS_GATE, T4);
  }
  const stopped = applyVerdict(current, { decision: 'fail', verifierId: 'ben', summary: 'issue 3' }, T5);
  assert.equal(stopped.stage, 'stopped');
  assert.equal(stopped.failedVerdicts, 3);
  assert.equal(stopped.stop.reason, 'retry-limit-reached');
});

test('nextAction asks to challenge the premise or split only from the second failed review', () => {
  const { gatedBug } = makeItemsByStage();
  const ctx = { svegaRoot: '/opt/svega' };
  const failedOnce = applyVerdict(gatedBug, { decision: 'fail', verifierId: 'ben', summary: 'issue 1' }, T4);
  assert.equal(failedOnce.stage, 'in-progress');
  assert.equal(failedOnce.failedVerdicts, 1);
  assert.ok(nextAction(failedOnce, OFFLINE_EMPTY, ctx).action.startsWith('address reviewer feedback ('));

  const failedTwice = applyVerdict(applyGate(failedOnce, PASS_GATE, T4), { decision: 'fail', verifierId: 'ben', summary: 'issue 2' }, T5);
  assert.equal(failedTwice.stage, 'in-progress');
  assert.equal(failedTwice.failedVerdicts, 2);
  const next = nextAction(failedTwice, OFFLINE_EMPTY, ctx);
  assert.equal(next.action, 'challenge the premise, close the contract, or split task-1 after 2 failed reviews (issue 2), then run svega task run-checks task-1');
  assert.equal(next.actor, 'owner');
  assert.equal(next.command, 'svega task run-checks task-1');
});

test('stopWork requires note for high-risk and user-requested-stop', () => {
  const { framedBug } = makeItemsByStage();
  assert.throws(() => stopWork(framedBug, 'high-risk', '   ', T1), /requires --note/);
  assert.throws(() => stopWork(framedBug, 'user-requested-stop', '', T1), /requires --note/);
  const ok = stopWork(framedBug, 'cannot-reproduce', '', T1);
  assert.equal(ok.stage, 'stopped');
  assert.equal(ok.stop.reason, 'cannot-reproduce');
});

test('reconcile enforces all 6 observation rules idempotently and never advances a created bug', () => {
  const { framedBug, framedChange, reproBug, gatedBug, verifiedBug } = makeItemsByStage();

  const bugWithCommits = reconcile(framedBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, T1);
  assert.equal(bugWithCommits.item.stage, 'created');
  assert.equal(bugWithCommits.changes.length, 0);

  const changeBuilding = reconcile(framedChange, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, T1);
  assert.equal(changeBuilding.item.stage, 'in-progress');
  assert.equal(changeBuilding.changes[0]?.to, 'in-progress');

  const reproBuilding = reconcile(reproBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, T1);
  assert.equal(reproBuilding.item.stage, 'in-progress');

  const staleGate = reconcile(gatedBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD2_SHA }, T4);
  assert.equal(staleGate.item.stage, 'in-progress');
  assert.equal(staleGate.changes[0]?.note, 'checks stale');

  const rebasedObs: WorkObservation = {
    worktreeExists: true,
    branchHeadSha: HEAD2_SHA,
    clean: true,
    verdictValid: { valid: true, carriedByPatchId: true, reason: 'carried' },
    remote: { available: true, pr: { number: 77, state: 'open', headSha: HEAD2_SHA, ci: 'passing' } },
  };
  const carriedOnce = reconcile(verifiedBug, rebasedObs, T4);
  assert.equal(carriedOnce.item.stage, 'review-passed');
  assert.equal(carriedOnce.item.rebases, 1);
  assert.equal(carriedOnce.item.pr, 77);
  const carriedTwice = reconcile(carriedOnce.item, rebasedObs, T5);
  assert.equal(carriedTwice.item.rebases, 1);

  const invalidated = reconcile(verifiedBug, {
    ...OFFLINE_EMPTY,
    branchHeadSha: HEAD2_SHA,
    verdictValid: { valid: false, carriedByPatchId: false, reason: 'Patch changed.' },
  }, T5);
  assert.equal(invalidated.item.stage, 'in-progress');
  assert.equal(invalidated.changes[0]?.note, 'Patch changed.');

  const mergedViaPr = reconcile(verifiedBug, {
    worktreeExists: false,
    remote: {
      available: true,
      pr: { number: 42, state: 'merged', headSha: HEAD_SHA, ci: 'passing', mergeCommitSha: MERGE_SHA, mergedAt: T5 },
    },
  }, T5);
  assert.equal(mergedViaPr.item.stage, 'merged');
  assert.equal(mergedViaPr.item.landing.mergeCommitSha, MERGE_SHA);
  assert.equal(mergedViaPr.item.landing.source, 'github');
  assert.equal(formatTaskStageLabel(mergedViaPr.item), 'PR merged');

  const mergedOffline = reconcile(verifiedBug, {
    worktreeExists: true,
    branchHeadSha: HEAD_SHA,
    clean: true,
    headIsAncestorOfTrunk: true,
    remote: { available: false, reason: 'gh not found' },
  }, T5);
  assert.equal(mergedOffline.item.stage, 'merged');
  assert.equal(mergedOffline.item.landing.mergeCommitSha, undefined);
  assert.equal(mergedOffline.item.landing.source, 'local-git');
  assert.equal(formatTaskStageLabel(mergedOffline.item), 'Commit included in target');
  const nextOffline = nextAction(mergedOffline.item, OFFLINE_EMPTY, { svegaRoot: '/opt/svega' });
  assert.equal(nextOffline.action, 'Commit included in target');
  assert.ok(!nextOffline.action.includes('PR #0'));
});

test('stuckFindings, nextAction, computeWorkMetrics, and text formatters cover every condition', () => {
  const { framedBug, framedChange, reproBug, buildingBug, gatedBug, verifiedBug, mergedBug, stoppedBug } = makeItemsByStage();
  const after30h = '2026-01-02T06:00:00.000Z';

  assert.deepEqual(
    stuckFindings(framedBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, after30h),
    ['commits before base reproduction', 'no commits for 30h'],
  );
  assert.ok(stuckFindings(gatedBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, after30h).some((s) => s.startsWith('waiting for reviewer')));
  assert.ok(stuckFindings(verifiedBug, {
    worktreeExists: false,
    remote: { available: true, pr: { number: 1, state: 'closed', headSha: HEAD_SHA, ci: 'failing' } },
  }, after30h).includes('PR closed unmerged'));
  assert.ok(stuckFindings(verifiedBug, {
    worktreeExists: true,
    remote: { available: true, pr: { number: 1, state: 'open', headSha: HEAD_SHA, ci: 'failing' } },
  }, after30h).includes('branch missing'));

  const weakReproBug = applyRepro(framedBug, PASSING_REPRO_RUN, true, T1);
  assert.ok(stuckFindings(weakReproBug, OFFLINE_EMPTY, T2).includes('command passed on base'));

  const ctx = { svegaRoot: '/opt/svega', trunkRef: 'main', verifySurface: 'npm run dev / playwright.config.ts' };
  const nextFramedBug = nextAction(framedBug, OFFLINE_EMPTY, ctx);
  assert.equal(nextFramedBug.actor, 'owner');
  assert.match(nextFramedBug.command ?? '', /svega task reproduce task-1/);
  assert.match(nextFramedBug.kickoff ?? '', /^Read \/opt\/svega\/skills\/svega\/worker\.md before anything else\./);

  const nextFramedChange = nextAction(framedChange, OFFLINE_EMPTY, ctx);
  assert.equal(nextFramedChange.actor, 'owner');
  assert.ok(nextFramedChange.kickoff?.includes('prints flag'));

  assert.equal(nextAction(reproBug, OFFLINE_EMPTY, ctx).actor, 'owner');
  assert.match(nextAction(buildingBug, { ...OFFLINE_EMPTY, clean: false }, ctx).action, /commit uncommitted/);
  assert.match(nextAction(applyGate(buildingBug, FAIL_GATE, T3), OFFLINE_EMPTY, ctx).action, /tsc/);
  assert.ok(nextAction(applyVerdict(gatedBug, { decision: 'fail', verifierId: 'ben', summary: 'fix edge case' }, T4), OFFLINE_EMPTY, ctx).kickoff?.includes('fix edge case'));

  const nextGated = nextAction(gatedBug, OFFLINE_EMPTY, ctx);
  assert.equal(nextGated.actor, 'verifier');
  assert.ok(nextGated.kickoff?.includes('What to test: npm run dev / playwright.config.ts'));
  assert.equal(gatedBug.stage, 'checks-passed');
  assert.ok(verifierKickoff(gatedBug, ctx).includes('svega task record-review task-1 --pass-with-notes'));
  assert.ok(!(nextGated.command ?? '').includes('--pass|'));

  assert.match(nextAction(verifiedBug, OFFLINE_EMPTY, ctx).command ?? '', /^gh pr create/);
  assert.match(nextAction({ ...verifiedBug, pr: 42 }, OFFLINE_EMPTY, {
    ...ctx,
    landingAction: 'merge',
    requiredCi: { status: 'passed', checks: [{ name: 'check', state: 'passed' }] },
  }).command ?? '', /svega task merge task-1/);
  assert.equal(nextAction({ ...verifiedBug, pr: 42 }, OFFLINE_EMPTY, { ...ctx, landingAction: 'merge' }).command, 'svega task check-merge task-1');
  assert.match(nextAction({ ...verifiedBug, pr: 42 }, OFFLINE_EMPTY, { ...ctx, landingAction: 'rebase-required' }).command ?? '', /git rebase main/);
  assert.equal(nextAction(markLandingPending(verifiedBug, 'queued', T4), OFFLINE_EMPTY, ctx).actor, 'none');

  const staleGated = reconcile(gatedBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD2_SHA }, T4).item;
  const metrics = computeWorkMetrics([framedBug, staleGated, mergedBug, stoppedBug], T5);
  assert.equal(metrics.openCount, 2);
  assert.equal(metrics.mergedCount, 1);
  assert.equal(metrics.stoppedCount, 1);
  assert.equal(metrics.firstPassVerifyRate, 1);
  assert.equal(metrics.strongReproCount, 2);
  assert.equal(metrics.staleGateCount, 1);
  assert.equal(metrics.medianFramedToMergedMs, Date.parse(T5) - Date.parse(T0));

  const statusText = formatWorkStatusText({
    items: [framedBug, mergedBug],
    observations: { 'task-1': OFFLINE_EMPTY },
    changes: [{ id: 'task-1', event: { at: T1, from: 'checks-passed', to: 'in-progress', cause: 'observed', note: 'checks stale' } }],
    stuck: { 'task-1': ['commits before base reproduction'] },
    recurring: [],
    metrics,
    remote: { available: false, reason: 'gh not authenticated' },
    legacyFleetOpenCount: 2,
    now: T5,
  });
  assert.match(statusText, /task-1 Checks passed → In progress \(checks stale\)/);
  assert.match(statusText, /task-1  Fix crash/);
  assert.match(statusText, /stuck: commits before base reproduction/);
  assert.match(statusText, /2 existing parallel-task records \(svega parallel-tasks refresh\)/);
  assert.match(statusText, /Remote: unavailable \(gh not authenticated\)/);
  assert.match(statusText.trimEnd().split('\n').at(-1) ?? '', /^next: /);

  const nextText = formatWorkNextText([nextGated]);
  assert.match(nextText, /task-1  Fix crash \[Checks passed\] verifier/);
  assert.match(nextText.trimEnd().split('\n').at(-1) ?? '', /^next: /);
});

test('nextAction asks for a fresh review instead of a merge when no verdict applies', () => {
  const { verifiedBug } = makeItemsByStage();
  const ctx = { svegaRoot: '/opt/svega', trunkRef: 'main' };
  const next = nextAction({ ...verifiedBug, pr: 42 }, OFFLINE_EMPTY, { ...ctx, landingAction: 'blocked-no-verdict' });
  assert.notEqual(next.actor, 'lander');
  assert.equal(next.command, undefined);
  assert.match(next.action, /fresh independent review of task-1 against the latest main/);
  assert.doesNotMatch(next.action, /merge/);
  assert.match(formatWorkNextText([next]), /fresh independent review/);
  assert.match(nextAction(verifiedBug, OFFLINE_EMPTY, { ...ctx, landingAction: 'blocked-no-verdict' }).command ?? '', /^gh pr create/);
  assert.equal(nextAction({ ...verifiedBug, pr: 42 }, OFFLINE_EMPTY, {
    ...ctx,
    landingAction: 'merge',
    requiredCi: { status: 'none-required' },
  }).command, 'svega task merge task-1');
});

test('nextAction fails closed for every negative required CI verdict', () => {
  const { verifiedBug } = makeItemsByStage();
  const verdicts: readonly (readonly [RequiredCiVerdict, RegExp])[] = [
    [{ status: 'failed', checks: [{ name: 'unit', state: 'failed' }] }, /required checks failed: unit/],
    [{ status: 'pending', checks: [{ name: 'build', state: 'pending' }] }, /required checks are pending: build/],
    [{ status: 'missing', checks: [{ name: 'lint', state: 'missing' }] }, /required checks are unconfirmed: lint/],
    [{ status: 'unproven', checks: [{ name: 'security', state: 'unproven' }] }, /required checks are unconfirmed: security/],
    [{ status: 'list-unreadable', reason: 'required list unavailable' }, /required CI data is unreadable \(required list unavailable\)/],
    [{ status: 'runs-unreadable', reason: 'run data unavailable' }, /required CI data is unreadable \(run data unavailable\)/],
    [{ status: 'passed', checks: [] }, /required CI verdict is invalid/],
    [{ status: 'passed', checks: [{ name: 'unit', state: 'pending' }] }, /required CI verdict is invalid/],
    [{ status: 'passed', checks: new Array<{ readonly name: string; readonly state: 'passed' }>(1) }, /required CI verdict is invalid/],
    [{ status: 'passed', checks: [{ name: 'unit', state: 'passed' }, { name: 'unit', state: 'passed' }] }, /required CI verdict is invalid/],
    [{ status: 'none-required', checks: [{ name: 'unit', state: 'failed' }] } as unknown as RequiredCiVerdict, /required CI verdict is invalid/],
    [{ status: 'green' } as unknown as RequiredCiVerdict, /required CI verdict is invalid/],
  ];
  for (const [requiredCi, expectedReason] of verdicts) {
    const next = nextAction({ ...verifiedBug, pr: 42 }, OFFLINE_EMPTY, {
      svegaRoot: '/opt/svega', landingAction: 'merge', requiredCi,
    });
    assert.equal(next.actor, 'none');
    assert.equal(next.command, 'svega task check-merge task-1');
    assert.match(next.action, expectedReason);
    assert.doesNotMatch(next.action, /\{"/);
  }
});

test('nextAction points a pinned-trunk fresh review at the latest PR base, not the recorded commit', () => {
  const { verifiedBug } = makeItemsByStage();
  for (const trunkRef of ['0123456789abcdef0123456789abcdef01234567', 'a'.repeat(64)]) {
    const next = nextAction({ ...verifiedBug, pr: 42 }, OFFLINE_EMPTY, {
      svegaRoot: '/opt/svega', trunkRef, landingAction: 'blocked-no-verdict',
    });
    assert.equal(next.command, undefined);
    assert.match(next.action, /fresh independent review of task-1 against the latest PR base \(/);
    assert.ok(!next.action.includes(trunkRef));
  }
});

async function gateStorePath(t: test.TestContext): Promise<string> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const dir = mkdtempSync(join(cacheRoot, 'work-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return defaultWorkStorePath(dir);
}

test('work store loads legacy gate proofs without execution evidence', async (t) => {
  const storePath = await gateStorePath(t);
  const { gatedBug } = makeItemsByStage();
  const legacy = { version: 1, updatedAt: T3, nextSeq: 2, items: [gatedBug] };
  writeFileSync(storePath, JSON.stringify(legacy));
  assert.deepEqual(await loadWorkStore(storePath), legacy);
});

test('work store preserves typed check and test evidence across gate updates', async (t) => {
  const storePath = await gateStorePath(t);
  const { buildingChange } = makeItemsByStage();
  const executions: readonly TestExecutionEvidence[] = [
    { status: 'success', format: 'tap', total: 3, passed: 2, failed: 0, skipped: 1, cancelled: 0 },
    { status: 'failure', format: 'node-spec', failed: 1 },
    { status: 'skipped', format: 'jest' },
    { status: 'unknown', format: 'vitest' },
    { status: 'not-run' },
  ];
  for (const testExecution of executions) {
    const proof: GateProof = {
      ...GATE_PROOF,
      checks: [
        { tool: 'custom', status: 'pass', customCheckId: 'integration', evidence: 'exercise', execution: 'success' },
        { tool: 'custom', status: 'skip', customCheckId: 'lint', evidence: 'static', execution: 'not-run' },
        { tool: 'custom', status: 'pass', execution: 'failure' },
      ],
      testMode: 'unit',
      testExecution,
    };
    const item = applyGate(buildingChange, { passed: true, proof }, T3);
    await updateWorkStore(storePath, (store) => ({
      store: { ...store, updatedAt: T3, nextSeq: 3, items: [item] },
      result: undefined,
    }));
    assert.deepEqual((await loadWorkStore(storePath)).items, [item]);
  }
});

test('work store rejects malformed check and test evidence in saved gates', async (t) => {
  const { gatedBug } = makeItemsByStage();
  const check = { tool: 'custom', status: 'pass' };
  const invalid = [
    { checks: [{ ...check, status: 'fail' }] },
    { checks: [{ ...check, customCheckId: ' ' }] },
    { checks: [{ ...check, customCheckId: 1 }] },
    { checks: [{ ...check, evidence: 'dynamic' }] },
    { checks: [{ ...check, execution: 'skipped' }] },
    { checks: [{ ...check, execution: 'unknown' }] },
    { testExecution: null },
    { testExecution: {} },
    { testExecution: { status: 'pass' } },
    { testExecution: { status: 'success', format: 'xml' } },
    { testExecution: { status: 'success', total: -1 } },
    { testExecution: { status: 'success', passed: 1.5 } },
    { testExecution: { status: 'success', failed: Number.MAX_SAFE_INTEGER + 1 } },
    { testExecution: { status: 'success', skipped: '0' } },
    { testExecution: { status: 'success', cancelled: null } },
  ];
  for (const fields of invalid) {
    await t.test(JSON.stringify(fields), async (subtest) => {
      const storePath = await gateStorePath(subtest);
      const item = { ...gatedBug, gate: { ...GATE_PROOF, ...fields } };
      writeFileSync(storePath, JSON.stringify({ version: 1, updatedAt: T3, nextSeq: 2, items: [item] }));
      await assert.rejects(() => loadWorkStore(storePath), /Invalid work store:/);
    });
  }
});

test('work store validates schema, decodes legacy wire stages/reasons, resolves dual IDs, and retries locks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'svega-work-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = defaultWorkStorePath(dir);

  const initial = await loadWorkStore(storePath);
  assert.equal(initial.nextSeq, 1);
  assert.equal(allocateWorkId(initial).id, 'task-1');

  const newer = JSON.stringify({ version: 2, updatedAt: T0, nextSeq: 1, items: [] });
  writeFileSync(storePath, newer);
  await assert.rejects(() => loadWorkStore(storePath), /Invalid work store: .*version 2/);
  assert.equal(readFileSync(storePath, 'utf8'), newer);

  writeFileSync(storePath, JSON.stringify({ version: 1, updatedAt: T0, nextSeq: 1, items: [{ id: 'w1', stage: 'merged', kind: 'bug' }] }));
  await assert.rejects(() => loadWorkStore(storePath), /Invalid work store:/);

  const legacyStoreRaw = {
    version: 1,
    updatedAt: T1,
    nextSeq: 2,
    items: [
      {
        id: 'w1',
        title: 'Legacy bug',
        kind: 'bug',
        ownerId: 'ana',
        binding: BINDING,
        stage: 'repro-verified',
        repro: {
          command: ['node', '-e', 'process.exit(1)'],
          exitCode: 1,
          stdoutDigest: '1'.repeat(64),
          stderrDigest: '2'.repeat(64),
          baseSha: BASE_SHA,
          expectation: 'fail',
          isolated: false,
          durationMs: 10,
          ranAt: T1,
        },
        rebases: 0,
        failedVerdicts: 0,
        reproAttempts: 1,
        createdAt: T0,
        updatedAt: T1,
        history: [
          { at: T0, from: 'none', to: 'framed', cause: 'add' },
          { at: T1, from: 'framed', to: 'repro-verified', cause: 'repro' },
        ],
      },
      {
        id: 'w5',
        title: 'Legacy stopped',
        kind: 'bug',
        ownerId: 'ana',
        binding: { ...BINDING, worktreeRoot: '/tmp/work-w5', branch: 'svega/work-w5' },
        stage: 'stopped',
        stoppedFrom: 'building',
        stop: { reason: 'operator-hold', note: 'paused', at: T1 },
        rebases: 0,
        failedVerdicts: 0,
        reproAttempts: 0,
        createdAt: T0,
        updatedAt: T1,
        history: [
          { at: T0, from: 'none', to: 'framed', cause: 'add' },
          { at: T1, from: 'building', to: 'stopped', cause: 'stop' },
        ],
      },
    ],
  };
  writeFileSync(storePath, JSON.stringify(legacyStoreRaw));
  const decoded = await loadWorkStore(storePath);
  assert.equal(decoded.items[0]?.id, 'w1');
  assert.equal(decoded.items[0]?.stage, 'base-result-recorded');
  assert.equal(decoded.items[0]?.history[0]?.to, 'created');
  assert.equal(decoded.items[1]?.stage, 'stopped');
  assert.equal(decoded.items[1]?.stage === 'stopped' ? decoded.items[1].stoppedFrom : undefined, 'in-progress');
  assert.equal(decoded.items[1]?.stage === 'stopped' ? decoded.items[1].stop.reason : undefined, 'user-requested-stop');
  assert.equal(formatTaskDisplayId('w1'), 'task-1');
  assert.equal(resolveWorkItem(decoded, 'task-1')?.id, 'w1');
  assert.equal(resolveWorkItem(decoded, 'w1')?.id, 'w1');
  assert.throws(() => resolveWorkItem(decoded, 'invalid-id'), /Invalid task ID/);
  assert.equal(allocateWorkId(decoded).id, 'task-6');

  const ambiguousStore = {
    ...decoded,
    items: [
      ...decoded.items,
      createWork({ title: 'Duplicate seq', kind: 'change', ownerId: 'ana', binding: BINDING }, 'task-1', T2),
    ],
  };
  assert.throws(() => resolveWorkItem(ambiguousStore, 'task-1'), /Ambiguous task ID/);
  assert.throws(() => resolveWorkItem(ambiguousStore, 'w1'), /Ambiguous task ID/);

  rmSync(storePath);
  const item = createWork({ title: 'Task', kind: 'change', ownerId: 'ana', binding: BINDING }, 'task-1', T0);
  const claimed = claimActiveRun(item, 'gate', process.pid, 'tok-1', T1, () => true);
  assert.throws(() => claimActiveRun(claimed, 'repro', process.pid, 'tok-2', T2, () => true), /task-1 has an active gate run/);
  const cleared = clearStaleActiveRun(claimed, () => false);
  assert.equal(cleared.activeRun, undefined);

  const handle = await acquireLock(dir, 'work');
  let releaseClock = 0;
  let released = false;
  const id = await updateWorkStore(storePath, (store) => {
    const alloc = allocateWorkId(store);
    const created = createWork({ title: 'After lock', kind: 'change', ownerId: 'ana', binding: BINDING }, alloc.id, T0);
    return { store: { ...store, nextSeq: alloc.nextSeq, items: [created] }, result: alloc.id };
  }, {
    lockTimeoutMs: 2000,
    now: () => releaseClock,
    sleep: async (ms) => {
      releaseClock += ms;
      if (releaseClock >= 80 && !released) {
        released = true;
        await releaseLock(handle);
      }
    },
  });
  assert.equal(id, 'task-1');

  const held = await acquireLock(dir, 'work');
  t.after(() => releaseLock(held));
  let expireClock = 0;
  await assert.rejects(
    () => updateWorkStore(storePath, (store) => ({ store, result: undefined }), {
      lockTimeoutMs: 60,
      now: () => expireClock,
      sleep: async (ms) => {
        expireClock += ms;
      },
    }),
    /Lock work is held by PID/,
  );
});
