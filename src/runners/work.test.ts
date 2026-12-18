import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyRepro, createWork } from '../core/work.js';
import type { GateReport, ResolvedPolicySet, WorkItem } from '../types.js';
import {
  checkReproCommandGuard,
  MAX_CAPTURE_BYTES,
  observeWork,
  runReproCommand,
  runWorkGate,
  writeReproArtifacts,
} from './work.js';
import type { WorkExecutor } from './work.js';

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

test('runReproCommand captures exit code, uncapped SHA-256 digests, exit 127, timeout, env scrubbing, and dep warnings', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'svega-repro-runner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scratchRoot = join(dir, 'scratch');

  const boom = await runReproCommand({
    argv: [process.execPath, '-e', "process.stdout.write('boom\\n'); process.stderr.write('Cannot find module x\\n'); process.exit(3)"],
    cwd: dir,
    env: process.env,
    timeoutMs: 10_000,
    scratchRoot,
    baseSha: BASE_SHA,
    isolated: false,
  });
  assert.equal(boom.run.exitCode, 3);
  assert.equal(boom.run.stdoutDigest, sha256('boom\n'));
  assert.equal(boom.run.stderrDigest, sha256('Cannot find module x\n'));
  assert.equal(boom.missingDependencyWarning, true);

  const artifacts = await writeReproArtifacts(join(dir, 'artifacts'), 1, boom);
  assert.equal(readFileSync(artifacts.stdoutPath, 'utf8'), 'boom\n');
  assert.match(readFileSync(artifacts.stderrPath, 'utf8'), /Cannot find module/);

  const missing = await runReproCommand({
    argv: ['definitely-not-a-command-svega-test'],
    cwd: dir,
    env: process.env,
    timeoutMs: 10_000,
    scratchRoot,
    baseSha: BASE_SHA,
    isolated: false,
  });
  assert.equal(missing.run.exitCode, 127);

  const timedOut = await runReproCommand({
    argv: [process.execPath, '-e', 'setTimeout(() => {}, 5000)'],
    cwd: dir,
    env: process.env,
    timeoutMs: 120,
    scratchRoot,
    baseSha: BASE_SHA,
    isolated: false,
  });
  assert.equal(timedOut.run.timedOut, true);

  const envCheck = await runReproCommand({
    argv: [process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.env))'],
    cwd: dir,
    env: {
      ...process.env,
      SVEGA_SIGNING_KEY: 'secret-1',
      SVEGA_VERIFIER_SIGNING_KEY: 'secret-2',
      SVEGA_ROOT_SIGNING_KEY: 'secret-3',
      SVEGA_VERIFIER_ID: 'v1',
      SVEGA_OWNER_ID: 'o1',
    },
    timeoutMs: 10_000,
    scratchRoot,
    baseSha: BASE_SHA,
    isolated: false,
  });
  const childEnv = JSON.parse(envCheck.stdout.toString('utf8')) as Record<string, string | undefined>;
  assert.equal(childEnv.SVEGA_SIGNING_KEY, undefined);
  assert.equal(childEnv.SVEGA_VERIFIER_SIGNING_KEY, undefined);
  assert.equal(childEnv.SVEGA_ROOT_SIGNING_KEY, undefined);
  assert.equal(childEnv.SVEGA_VERIFIER_ID, undefined);
  assert.equal(childEnv.SVEGA_OWNER_ID, undefined);
  assert.equal(childEnv.TMPDIR, join(scratchRoot, 'tmp'));
  assert.equal(childEnv.XDG_CACHE_HOME, join(scratchRoot, 'cache'));

  const huge = Buffer.alloc(MAX_CAPTURE_BYTES + 4096, 'x');
  const mockExecutor: WorkExecutor = async () => ({
    exitCode: 2,
    signal: null,
    timedOut: false,
    stdout: huge,
    stderr: Buffer.alloc(0),
    durationMs: 5,
  });
  const capped = await runReproCommand({
    argv: ['fake'],
    cwd: dir,
    env: {},
    timeoutMs: 1000,
    scratchRoot,
    baseSha: BASE_SHA,
    isolated: true,
    executor: mockExecutor,
  });
  assert.equal(capped.stdoutTruncated, true);
  assert.equal(capped.run.stdoutDigest, sha256(huge));
  assert.ok(capped.stdout.toString('utf8').endsWith('... [truncated]\n'));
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
