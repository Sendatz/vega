import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyRepro, createWork } from '../core/work.js';
import type { GateReport, ResolvedPolicySet, WorkItem } from '../types.js';
import {
  checkReproCommandGuard,
  observeWork,
  runWorkGate,
  type RunWorkGateOptions,
  type WorkExecutor,
} from './work.js';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const TREE_SHA = 'c'.repeat(40);
const T0 = '2026-01-01T00:00:00.000Z';

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function sampleItem(worktreeRoot: string, kind: 'change' | 'bug' = 'bug'): WorkItem {
  return createWork({
    title: 'Sample',
    kind,
    ownerId: 'ana',
    binding: { ownership: 'vega', worktreeRoot, branch: 'svega/work-w1', baseRef: 'main', baseSha: BASE_SHA },
  }, 'w1', T0);
}

test('checkReproCommandGuard blocks core rules, nested sh -c, and pack blockedCommands', () => {
  assert.equal(checkReproCommandGuard(['git', 'push', '--force', 'origin', 'main']).action, 'block');
  assert.equal(checkReproCommandGuard(['sh', '-c', 'git push --force origin main']).action, 'block');
  assert.equal(checkReproCommandGuard(['node', '-e', 'process.exit(3)']).action, 'allow');

  const policy: ResolvedPolicySet = {
    packs: [],
    policyPreset: 'standard',
    protectedPaths: [],
    patternChecks: [],
    blockedCommands: [{
      id: 'pack/no-drop-db',
      match: 'dropdb',
      reason: 'Dropping DB is blocked',
      suggestedCommand: 'use isolated test db',
      origin: { packId: 'org', scope: 'org' },
    }],
    checks: [],
    tests: {},
    workflows: [],
    skills: [],
    conventions: [],
    reviewCriteria: [],
    lockedRuleIds: [],
    formalDirs: [],
    repositoryModelDirs: [],
    requiredModelChecks: [],
  };
  assert.equal(checkReproCommandGuard(['dropdb', 'prod'], policy).action, 'block');
});

test('runWorkGate enforces tree snapshot integrity, vacuous gate rejection, and repro rerun', async () => {
  const item = sampleItem('/tmp/wt', 'change');
  const vacuousReport: GateReport = {
    stack: 'generic',
    worktreeRoot: '/tmp/wt',
    baseSha: BASE_SHA,
    status: 'pass',
    totalDurationMs: 10,
    checks: [
      { tool: 'js-syntax', mode: 'diff-files', status: 'skip', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node --check' },
      { tool: 'suppression', mode: 'diff-lines', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'suppression' },
      { tool: 'policy', mode: 'diff-lines', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'policy' },
    ],
  };
  const vacuous = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => vacuousReport,
  });
  assert.equal(vacuous.passed, false);
  assert.match(vacuous.reason ?? '', /Nothing exercised this change\. Run svega pack generate\./);

  let snapCount = 0;
  const mutated = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => (snapCount++ === 0 ? TREE_SHA : 'e'.repeat(40)),
    check: async () => vacuousReport,
  });
  assert.equal(mutated.passed, false);
  assert.match(mutated.reason ?? '', /The worktree changed during the gate\./);

  const command = ['node', '--test', 'regression.test.js'];
  const failingTap = 'TAP version 13\n1..1\nnot ok 1 - regression behavior\n  error: expected fixed behavior\n# tests 1\n# pass 0\n# fail 1\n';
  const passingTap = 'TAP version 13\n1..1\nok 1 - regression behavior\n# tests 1\n# pass 1\n# fail 0\n';
  const withReproItem = applyRepro(sampleItem('/tmp/wt'), {
    command,
    exitCode: 1,
    timedOut: false,
    stdoutDigest: sha256(failingTap),
    stderrDigest: sha256(''),
    baseSha: BASE_SHA,
    isolated: false,
    durationMs: 10,
  }, false, T0);
  const gateWithRerun = (match: { readonly matchedFailure?: boolean }) => runWorkGate({
    item: withReproItem,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => vacuousReport,
    rerunRepro: async () => ({
      run: {
        command,
        exitCode: 0,
        timedOut: false,
        stdoutDigest: sha256(passingTap),
        stderrDigest: sha256(''),
        baseSha: BASE_SHA,
        isolated: false,
        durationMs: 10,
      },
      stdoutTruncated: false,
      stderrTruncated: false,
      execution: { status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 },
      ...match,
    }),
  });
  const withRepro = await gateWithRerun({ matchedFailure: true });
  assert.equal(withRepro.passed, true);
  assert.equal(withRepro.proof.treeSha, TREE_SHA);
  assert.equal(withRepro.proof.reproRerun?.exitCode, 0);

  for (const match of [{ matchedFailure: false }, {}]) {
    const unmatched = await gateWithRerun(match);
    assert.equal(unmatched.passed, false);
    assert.equal(unmatched.reason, 'repro: assertion mismatch');
  }
});

test('runWorkGate requires a recorded failure decision for npm script repros and keeps other proof failures first', async () => {
  const run = { exitCode: 0, timedOut: false, stdoutDigest: sha256('green'), stderrDigest: sha256(''), baseSha: BASE_SHA, isolated: false, durationMs: 1 };
  const gate = (command: readonly string[], match: Pick<Awaited<ReturnType<NonNullable<RunWorkGateOptions['rerunRepro']>>>, 'matchedFailure'>, exitCode = 0) => runWorkGate({
    item: applyRepro(sampleItem('/tmp/wt'), { ...run, command, exitCode: 1 }, false, T0),
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => ({ stack: 'generic', worktreeRoot: '/tmp/wt', baseSha: BASE_SHA, status: 'pass', totalDurationMs: 1, checks: [] }),
    rerunRepro: async () => ({
      run: { ...run, command, exitCode },
      stdoutTruncated: false,
      stderrTruncated: false,
      execution: { status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 },
      ...match,
    }),
  });
  for (const command of [['npm', 'test'], ['npm', 'start'], ['npm', 'runScript', 'repro'], ['C:\\nodejs\\npm.cmd', 'run', 'repro'],
    ['npm', '--tag', 'install', 'test'], ['npm', '--user-agent', 'view', 'test'], ['npm', '--silent', 'install-test']]) {
    for (const match of [{ matchedFailure: false }, {}]) {
      const blocked = await gate(command, match);
      assert.equal(blocked.passed ? 'passed' : blocked.reason, 'repro: assertion mismatch');
    }
    assert.equal((await gate(command, { matchedFailure: true })).passed, true);
  }
  assert.equal((await gate(['npm', 'run', 'repro'], { matchedFailure: 'not-node' })).passed, true);
  for (const command of [['npm', 'install-test'], ['npm', 'install']]) {
    const blocked = await gate(command, { matchedFailure: false });
    assert.equal(blocked.passed ? 'passed' : blocked.reason, 'repro: assertion mismatch');
    for (const match of [{ matchedFailure: true }, { matchedFailure: 'not-node' as const }, {}]) {
      assert.equal((await gate(command, match)).passed, true);
    }
  }
  assert.equal((await gate(['npm', '--silent', 'install'], { matchedFailure: 'not-node' })).passed, true);
  assert.equal((await gate(['node', '--test', 'bug.test.js'], { matchedFailure: 'not-node' })).passed, false);
  const exited = await gate(['npm', 'test'], { matchedFailure: false }, 1);
  assert.equal(exited.passed ? 'passed' : exited.reason, 'repro: exited 1 (expected 0)');
  assert.equal((await gate(['custom-repro'], {})).passed, true);
});

test('observeWork handles offline gh, no PR, PR states with CI rollup, invalid JSON, and budget exhaustion', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'svega-observe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const item = sampleItem(dir);

  const mock = (ghResponse: { exitCode: number; stdout?: string; stderr?: string; timedOut?: boolean }): WorkExecutor =>
    async (command, args) => {
      if (command === 'git') {
        if (args[0] === 'rev-parse') return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from(`${HEAD_SHA}\n`), stderr: Buffer.alloc(0), durationMs: 1 };
        if (args[0] === 'status') return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), durationMs: 1 };
        if (args[0] === 'merge-base') return { exitCode: 1, signal: null, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), durationMs: 1 };
      }
      return {
        exitCode: ghResponse.exitCode,
        signal: null,
        timedOut: ghResponse.timedOut ?? false,
        stdout: Buffer.from(ghResponse.stdout ?? ''),
        stderr: Buffer.from(ghResponse.stderr ?? ''),
        durationMs: 1,
      };
    };

  const missingGh = await observeWork({ item, trunkRef: 'main', executor: mock({ exitCode: 127 }) });
  assert.equal(missingGh.worktreeExists, true);
  assert.equal(missingGh.branchHeadSha, HEAD_SHA);
  assert.equal(missingGh.clean, true);
  assert.equal(missingGh.headIsAncestorOfTrunk, false);
  assert.deepEqual(missingGh.remote, { available: false, reason: 'gh not found' });

  const noPr = await observeWork({ item, trunkRef: 'main', executor: mock({ exitCode: 1, stderr: 'no pull requests found for branch' }) });
  assert.deepEqual(noPr.remote, { available: true });

  const badJson = await observeWork({ item, trunkRef: 'main', executor: mock({ exitCode: 0, stdout: '{bad' }) });
  assert.equal(badJson.remote.available, false);

  const openPr = await observeWork({
    item,
    trunkRef: 'main',
    executor: mock({
      exitCode: 0,
      stdout: JSON.stringify({
        number: 19,
        state: 'OPEN',
        headRefOid: HEAD_SHA,
        statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }],
      }),
    }),
  });
  assert.equal(openPr.remote.available, true);
  assert.equal(openPr.remote.pr?.number, 19);
  assert.equal(openPr.remote.pr?.ci, 'failing');

  const expiredBudget = await observeWork({
    item,
    trunkRef: 'main',
    executor: mock({ exitCode: 0, stdout: '{}' }),
    remoteDeadlineMs: Date.now() - 1000,
  });
  assert.deepEqual(expiredBudget.remote, { available: false, reason: 'remote budget exceeded' });
});

test('runWorkGate blocks on failing model outcomes, persists model evidence, and never lets a model alone satisfy exercising checks', async () => {
  const item = createWork({
    title: 'Sample',
    kind: 'change',
    ownerId: 'ana',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/wt', branch: 'svega/work-w1', baseRef: 'main', baseSha: BASE_SHA },
  }, 'w1', T0);
  const policyHash = 'a'.repeat(64);
  const baseCheck = {
    tool: 'tsc' as const,
    mode: 'diff-lines' as const,
    status: 'pass' as const,
    durationMs: 10,
    blocking: [],
    suppressedBaselineCount: 0,
    command: 'tsc --noEmit',
  };
  const blockingModel = {
    id: 'retry-once',
    origin: { source: 'repository' as const, root: '/tmp/wt/formal' },
    policy: 'advisory' as const,
    blocking: true,
    solverStatus: 'fail' as const,
    mutantStatus: 'not-run' as const,
    witnessStatus: 'not-run' as const,
    driftStatus: 'current' as const,
    invariant: 'atMostOnce',
    detail: 'Quint produced a counterexample for invariant atMostOnce.',
    durationMs: 15,
  };

  const failed = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash,
    snapshot: async () => 'tree-1',
    check: async () => ({
      stack: 'node-ts',
      worktreeRoot: item.binding.worktreeRoot,
      baseSha: BASE_SHA,
      status: 'fail',
      checks: [baseCheck],
      models: [blockingModel],
      totalDurationMs: 25,
    }),
  });
  assert.equal(failed.passed, false);
  assert.equal(failed.failure.models?.length, 1);
  assert.equal(failed.failure.models?.[0]?.id, 'retry-once');
  assert.match(failed.failure.failing[0] ?? '', /model:retry-once/);

  const advisoryModel = {
    ...blockingModel,
    blocking: false,
    solverStatus: 'inconclusive' as const,
    detail: 'Quint did not run: Quint CLI was not found on PATH.',
  };
  const passedWithWarning = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash,
    snapshot: async () => 'tree-1',
    check: async () => ({
      stack: 'node-ts',
      worktreeRoot: item.binding.worktreeRoot,
      baseSha: BASE_SHA,
      status: 'pass',
      checks: [
        baseCheck,
        { ...baseCheck, tool: 'node-test', execution: 'success' },
      ],
      models: [advisoryModel],
      modelWarnings: ['Model retry-once (advisory): Quint did not run. Run `svega doctor`.'],
      totalDurationMs: 15,
    }),
  });
  assert.equal(passedWithWarning.passed, true);
  assert.equal(passedWithWarning.proof.models?.length, 1);
  assert.equal(passedWithWarning.proof.modelWarnings?.length, 1);

  const vacuousWithModel = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash,
    snapshot: async () => 'tree-1',
    check: async () => ({
      stack: 'generic',
      worktreeRoot: item.binding.worktreeRoot,
      baseSha: BASE_SHA,
      status: 'pass',
      checks: [{
        tool: 'suppression',
        mode: 'diff-lines',
        status: 'pass',
        durationMs: 1,
        blocking: [],
        suppressedBaselineCount: 0,
        command: 'suppression',
      }],
      models: [{ ...advisoryModel, solverStatus: 'pass' }],
      totalDurationMs: 5,
    }),
  });
  assert.equal(vacuousWithModel.passed, false);
  assert.match(vacuousWithModel.reason ?? '', /Nothing exercised this change/);
});
