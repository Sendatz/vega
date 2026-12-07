import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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
  formatWorkNextText,
  formatWorkStatusText,
  loadWorkStore,
  markLandingPending,
  nextAction,
  reconcile,
  stopWork,
  stuckFindings,
  updateWorkStore,
  verifierKickoff,
} from './work.js';
import type { GateOutcome, ReproRun } from './work.js';
import type {
  GateProof,
  ReproProof,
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
  AssertExact<Extract<WorkItem, { stage: 'building'; kind: 'bug' }>['repro'], ReproProof>,
  AssertExact<Extract<WorkItem, { stage: 'gated'; kind: 'bug' }>['repro'], ReproProof>,
  AssertExact<Extract<WorkItem, { stage: 'verified' }>['gate'], GateProof>,
  AssertExact<Extract<WorkItem, { stage: 'verified' }>['verdict'], WorkVerdictRef>,
  AssertExact<Extract<WorkItem, { stage: 'repro-verified' }>['kind'], 'bug'>,
  AssertExact<'repro' extends keyof Extract<WorkItem, { stage: 'framed'; kind: 'bug' }> ? true : false, false>,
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
  const framedBug = createWork({ title: 'Fix crash', kind: 'bug', ownerId: 'ana', binding: BINDING, contract: 'no crash' }, 'w1', T0);
  const framedChange = createWork({ title: 'Add flag', kind: 'change', ownerId: 'ana', binding: BINDING, contract: 'prints flag' }, 'w2', T0);
  const reproBug = applyRepro(framedBug, FAILING_REPRO_RUN, false, T1);
  const buildingBug = reconcile(reproBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, T2).item;
  const buildingChange = reconcile(framedChange, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, T2).item;
  const gatedBug = applyGate(buildingBug, PASS_GATE, T3);
  const gatedChange = applyGate(buildingChange, PASS_GATE, T3);
  const verifiedBug = applyVerdict(gatedBug, {
    decision: 'pass', prRef: 'work:w1', verifierId: 'ben', headSha: HEAD_SHA, patchId: PATCH_ID, recordedAt: T4,
  }, T4);
  const verifiedChange = applyVerdict(gatedChange, {
    decision: 'pass-notes', prRef: 'work:w2', verifierId: 'ben', headSha: HEAD_SHA, patchId: PATCH_ID, recordedAt: T4,
  }, T4);
  const mergedBug = applyLanding(verifiedBug, LANDING, T5);
  const stoppedBug = stopWork(framedBug, 'not-reproduced', 'cannot reproduce', T1);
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
      run: (item) => stopWork(item, 'operator-hold', 'holding', T5),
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

test('applyRepro handles exit 0, --allow-pass, exit 126/127, timeout, signal, and change characterization', () => {
  const bug = createWork({ title: 'Bug', kind: 'bug', ownerId: 'ana', binding: BINDING }, 'w1', T0);
  const noProof = applyRepro(bug, PASSING_REPRO_RUN, false, T1);
  assert.equal(noProof.stage, 'framed');
  assert.equal(noProof.reproAttempts, 1);

  const weak = applyRepro(noProof, PASSING_REPRO_RUN, true, T2);
  assert.equal(weak.stage, 'repro-verified');
  assert.equal(weak.repro.expectation, 'pass');
  assert.equal(weak.reproAttempts, 2);

  assert.throws(() => applyRepro(bug, { ...FAILING_REPRO_RUN, exitCode: 127 }, false, T1), /exit 127/);
  assert.throws(() => applyRepro(bug, { ...FAILING_REPRO_RUN, exitCode: 126 }, false, T1), /exit 126/);
  assert.throws(() => applyRepro(bug, { ...FAILING_REPRO_RUN, timedOut: true, exitCode: null }, false, T1), /timed out/);
  assert.throws(() => applyRepro(bug, { ...FAILING_REPRO_RUN, signal: 'SIGKILL', exitCode: null }, false, T1), /SIGKILL/);

  const change = createWork({ title: 'Feature', kind: 'change', ownerId: 'ana', binding: BINDING }, 'w2', T0);
  const characterized = applyRepro(change, PASSING_REPRO_RUN, true, T1);
  assert.equal(characterized.stage, 'framed');
  assert.equal(characterized.kind, 'change');
  assert.equal(characterized.repro?.expectation, 'pass');
});

test('applyVerdict rejects same owner and stops item on third failure with max-retries', () => {
  const { gatedBug } = makeItemsByStage();
  assert.throws(
    () => applyVerdict(gatedBug, {
      decision: 'pass', prRef: 'work:w1', verifierId: 'ana', headSha: HEAD_SHA, patchId: PATCH_ID, recordedAt: T4,
    }, T4),
    /Verifier must differ from the owner \(ana\)/,
  );

  let current: WorkItem = gatedBug;
  for (let round = 1; round <= 2; round++) {
    current = applyVerdict(current, { decision: 'fail', verifierId: 'ben', summary: `issue ${round}` }, T4);
    assert.equal(current.stage, 'building');
    assert.equal(current.failedVerdicts, round);
    assert.equal(current.lastVerdict?.summary, `issue ${round}`);
    current = applyGate(current, PASS_GATE, T4);
  }
  const stopped = applyVerdict(current, { decision: 'fail', verifierId: 'ben', summary: 'issue 3' }, T5);
  assert.equal(stopped.stage, 'stopped');
  assert.equal(stopped.failedVerdicts, 3);
  assert.equal(stopped.stop.reason, 'max-retries');
});

test('stopWork requires note for high-risk and operator-hold', () => {
  const { framedBug } = makeItemsByStage();
  assert.throws(() => stopWork(framedBug, 'high-risk', '   ', T1), /requires --note/);
  assert.throws(() => stopWork(framedBug, 'operator-hold', '', T1), /requires --note/);
  const ok = stopWork(framedBug, 'not-reproduced', '', T1);
  assert.equal(ok.stage, 'stopped');
  assert.equal(ok.stop.reason, 'not-reproduced');
});

test('reconcile enforces all 6 observation rules idempotently and never advances a framed bug', () => {
  const { framedBug, framedChange, reproBug, gatedBug, verifiedBug } = makeItemsByStage();

  const bugWithCommits = reconcile(framedBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, T1);
  assert.equal(bugWithCommits.item.stage, 'framed');
  assert.equal(bugWithCommits.changes.length, 0);

  const changeBuilding = reconcile(framedChange, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, T1);
  assert.equal(changeBuilding.item.stage, 'building');
  assert.equal(changeBuilding.changes[0]?.to, 'building');

  const reproBuilding = reconcile(reproBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, T1);
  assert.equal(reproBuilding.item.stage, 'building');

  const staleGate = reconcile(gatedBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD2_SHA }, T4);
  assert.equal(staleGate.item.stage, 'building');
  assert.equal(staleGate.changes[0]?.note, 'gate stale');

  const rebasedObs: WorkObservation = {
    worktreeExists: true,
    branchHeadSha: HEAD2_SHA,
    clean: true,
    verdictValid: { valid: true, carriedByPatchId: true, reason: 'carried' },
    remote: { available: true, pr: { number: 77, state: 'open', headSha: HEAD2_SHA, ci: 'passing' } },
  };
  const carriedOnce = reconcile(verifiedBug, rebasedObs, T4);
  assert.equal(carriedOnce.item.stage, 'verified');
  assert.equal(carriedOnce.item.rebases, 1);
  assert.equal(carriedOnce.item.pr, 77);
  const carriedTwice = reconcile(carriedOnce.item, rebasedObs, T5);
  assert.equal(carriedTwice.item.rebases, 1);

  const invalidated = reconcile(verifiedBug, {
    ...OFFLINE_EMPTY,
    branchHeadSha: HEAD2_SHA,
    verdictValid: { valid: false, carriedByPatchId: false, reason: 'Patch changed.' },
  }, T5);
  assert.equal(invalidated.item.stage, 'building');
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

  const mergedOffline = reconcile(verifiedBug, {
    worktreeExists: true,
    branchHeadSha: HEAD_SHA,
    clean: true,
    headIsAncestorOfTrunk: true,
    remote: { available: false, reason: 'gh not found' },
  }, T5);
  assert.equal(mergedOffline.item.stage, 'merged');
  assert.equal(mergedOffline.item.landing.mergeCommitSha, undefined);
});

test('stuckFindings, nextAction, computeWorkMetrics, and text formatters cover every condition', () => {
  const { framedBug, framedChange, reproBug, buildingBug, gatedBug, verifiedBug, mergedBug, stoppedBug } = makeItemsByStage();
  const after30h = '2026-01-02T06:00:00.000Z';

  assert.deepEqual(
    stuckFindings(framedBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, after30h),
    ['commits before repro proof', 'no commits for 30h'],
  );
  assert.ok(stuckFindings(gatedBug, { ...OFFLINE_EMPTY, branchHeadSha: HEAD_SHA }, after30h).some((s) => s.startsWith('waiting for verifier')));
  assert.ok(stuckFindings(verifiedBug, {
    worktreeExists: false,
    remote: { available: true, pr: { number: 1, state: 'closed', headSha: HEAD_SHA, ci: 'failing' } },
  }, after30h).includes('PR closed unmerged'));
  assert.ok(stuckFindings(verifiedBug, {
    worktreeExists: true,
    remote: { available: true, pr: { number: 1, state: 'open', headSha: HEAD_SHA, ci: 'failing' } },
  }, after30h).includes('branch missing'));

  const weakReproBug = applyRepro(framedBug, PASSING_REPRO_RUN, true, T1);
  assert.ok(stuckFindings(weakReproBug, OFFLINE_EMPTY, T2).includes('weak repro'));

  const ctx = { svegaRoot: '/opt/svega', trunkRef: 'main', verifySurface: 'npm run dev / playwright.config.ts' };
  const nextFramedBug = nextAction(framedBug, OFFLINE_EMPTY, ctx);
  assert.equal(nextFramedBug.actor, 'owner');
  assert.match(nextFramedBug.command ?? '', /svega work repro w1/);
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
  assert.ok(nextGated.kickoff?.includes('Verify surface: npm run dev / playwright.config.ts'));
  assert.equal(gatedBug.stage, 'gated');
  assert.ok(verifierKickoff(gatedBug, ctx).includes('svega work verdict w1 --pass-notes'));

  assert.match(nextAction(verifiedBug, OFFLINE_EMPTY, ctx).command ?? '', /^gh pr create/);
  assert.match(nextAction({ ...verifiedBug, pr: 42 }, OFFLINE_EMPTY, { ...ctx, landingAction: 'merge' }).command ?? '', /svega work land w1 --merge/);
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
    observations: { w1: OFFLINE_EMPTY },
    changes: [{ id: 'w1', event: { at: T1, from: 'gated', to: 'building', cause: 'observed', note: 'gate stale' } }],
    stuck: { w1: ['commits before repro proof'] },
    recurring: [],
    metrics,
    remote: { available: false, reason: 'gh not authenticated' },
    legacyFleetOpenCount: 2,
    now: T5,
  });
  assert.match(statusText, /w1 gated → building \(gate stale\)/);
  assert.match(statusText, /2 legacy fleet items \(svega fleet audit\)/);
  assert.match(statusText, /Remote: unavailable \(gh not authenticated\)/);
  assert.match(statusText.trimEnd().split('\n').at(-1) ?? '', /^next: /);

  const nextText = formatWorkNextText([nextGated]);
  assert.match(nextText, /w1 \[gated\] verifier/);
  assert.match(nextText.trimEnd().split('\n').at(-1) ?? '', /^next: /);
});

test('work store validates schema, rejects newer versions without resetting, checks activeRun, and retries locks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'svega-work-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = defaultWorkStorePath(dir);

  const initial = await loadWorkStore(storePath);
  assert.equal(initial.nextSeq, 1);
  assert.equal(allocateWorkId(initial).id, 'w1');

  const newer = JSON.stringify({ version: 2, updatedAt: T0, nextSeq: 1, items: [] });
  writeFileSync(storePath, newer);
  await assert.rejects(() => loadWorkStore(storePath), /Invalid work store: .*version 2/);
  assert.equal(readFileSync(storePath, 'utf8'), newer);

  writeFileSync(storePath, JSON.stringify({ version: 1, updatedAt: T0, nextSeq: 1, items: [{ id: 'w1', stage: 'merged', kind: 'bug' }] }));
  await assert.rejects(() => loadWorkStore(storePath), /Invalid work store:/);

  rmSync(storePath);
  const item = createWork({ title: 'Task', kind: 'change', ownerId: 'ana', binding: BINDING }, 'w1', T0);
  const claimed = claimActiveRun(item, 'gate', process.pid, 'tok-1', T1, () => true);
  assert.throws(() => claimActiveRun(claimed, 'repro', process.pid, 'tok-2', T2, () => true), /w1 has an active gate run/);
  const cleared = clearStaleActiveRun(claimed, () => false);
  assert.equal(cleared.activeRun, undefined);

  const handle = await acquireLock(dir, 'work');
  setTimeout(() => { void releaseLock(handle); }, 80);
  const id = await updateWorkStore(storePath, (store) => {
    const alloc = allocateWorkId(store);
    const created = createWork({ title: 'After lock', kind: 'change', ownerId: 'ana', binding: BINDING }, alloc.id, T0);
    return { store: { ...store, nextSeq: alloc.nextSeq, items: [created] }, result: alloc.id };
  }, { lockTimeoutMs: 2000 });
  assert.equal(id, 'w1');

  const held = await acquireLock(dir, 'work');
  t.after(() => releaseLock(held));
  await assert.rejects(
    () => updateWorkStore(storePath, (store) => ({ store, result: undefined }), { lockTimeoutMs: 60 }),
    /Lock work is held by PID/,
  );
});
