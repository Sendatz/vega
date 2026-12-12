import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWork } from '../core/work.js';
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

function sampleItem(worktreeRoot: string): WorkItem {
  return createWork({
    title: 'Sample',
    kind: 'bug',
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

test('runReproCommand does not count an empty extensionless Node entry as an executed test', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'svega-repro-load-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'worktree');
  mkdirSync(join(cwd, 'checks'), { recursive: true });
  writeFileSync(join(cwd, 'checks', 'load'), '');
  writeFileSync(join(cwd, 'route.test.mjs'), "import test from 'node:test'; test('/health', () => {});\n");

  for (const reporter of ['tap', 'spec']) {
    const statusOf = async (entry: string) => {
      const output = await runReproCommand({
        argv: [process.execPath, '--test', `--test-reporter=${reporter}`, entry],
        cwd,
        env: process.env,
        timeoutMs: 30_000,
        scratchRoot: join(dir, 'scratch'),
        baseSha: BASE_SHA,
        isolated: false,
      });
      assert.equal(output.run.exitCode, 0);
      assert.equal('execution' in output.run, false);
      return output.execution.status;
    };
    assert.equal(await statusOf('checks/load'), 'unknown', reporter);
    assert.equal(await statusOf('route.test.mjs'), 'success', reporter);
  }
});

test('runWorkGate enforces tree snapshot integrity, vacuous gate rejection, and repro rerun', async () => {
  const item = sampleItem('/tmp/wt');
  const vacuousReport: GateReport = {
    stack: 'generic',
    worktreeRoot: '/tmp/wt',
    baseSha: BASE_SHA,
    status: 'pass',
    totalDurationMs: 10,
    checks: [
      { tool: 'js-syntax', mode: 'diff-files', status: 'skip', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node --check' },
      { tool: 'tsc', mode: 'diff-files', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'tsc --noEmit' },
      { tool: 'depcruise', mode: 'diff-files', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'depcruise' },
      { tool: 'pattern', mode: 'diff-lines', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'pattern' },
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

  const withTest = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => vacuousReport,
    test: async () => ({ mode: 'unit', status: 'pass', execution: { status: 'success' }, exitCode: 0, stderr: '' }),
  });
  assert.equal(withTest.passed, true);
  assert.equal(withTest.proof.testMode, 'unit');

  const unclassifiedCustomReport: GateReport = {
    ...vacuousReport,
    checks: [
      ...vacuousReport.checks,
      { tool: 'custom', customCheckId: 'smoke', mode: 'baseline-fingerprint', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node smoke.mjs' },
    ],
  };
  const withUnclassifiedCustom = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => unclassifiedCustomReport,
  });
  assert.equal(withUnclassifiedCustom.passed, false);
  assert.match(withUnclassifiedCustom.reason ?? '', /Nothing exercised this change/);

  const staticCustomReport: GateReport = {
    ...vacuousReport,
    checks: [
      ...vacuousReport.checks,
      { tool: 'js-syntax', customCheckId: 'custom-syntax', mode: 'baseline-fingerprint', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node --check app.js' },
    ],
  };
  const withStaticCustom = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => staticCustomReport,
  });
  assert.equal(withStaticCustom.passed, false);
  assert.match(withStaticCustom.reason ?? '', /Nothing exercised this change/);

  const declaredStaticEvidenceReport: GateReport = {
    ...vacuousReport,
    checks: [
      ...vacuousReport.checks,
      { tool: 'js-syntax', customCheckId: 'custom-syntax', evidence: 'exercise', mode: 'baseline-fingerprint', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node --check app.js' },
    ],
  };
  const withDeclaredStaticEvidence = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => declaredStaticEvidenceReport,
  });
  assert.equal(withDeclaredStaticEvidence.passed, false);
  assert.match(withDeclaredStaticEvidence.reason ?? '', /Nothing exercised this change/);

  const customEvidenceReport: GateReport = {
    ...vacuousReport,
    checks: [
      ...vacuousReport.checks,
      { tool: 'custom', customCheckId: 'smoke', evidence: 'exercise', execution: 'success', mode: 'baseline-fingerprint', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node smoke.mjs' },
    ],
  };
  const withCustomEvidence = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => customEvidenceReport,
  });
  assert.equal(withCustomEvidence.passed, true);
  assert.equal(withCustomEvidence.proof.checks.find((check) => check.customCheckId === 'smoke')?.status, 'pass');
  assert.equal(withCustomEvidence.proof.checks.find((check) => check.customCheckId === 'smoke')?.evidence, 'exercise');
  assert.equal(withCustomEvidence.proof.checks.find((check) => check.customCheckId === 'smoke')?.execution, 'success');

  const runnerToolEvidenceReport: GateReport = {
    ...vacuousReport,
    checks: [
      ...vacuousReport.checks,
      { tool: 'node-test', execution: 'success', mode: 'baseline-fingerprint', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node --test' },
    ],
  };
  const withRunnerToolEvidence = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => runnerToolEvidenceReport,
  });
  assert.equal(withRunnerToolEvidence.passed, true);

  const unsuccessfulEvidenceReport = (execution: 'failure' | 'not-run'): GateReport => ({
    ...vacuousReport,
    checks: [
      ...vacuousReport.checks,
      { tool: 'custom', customCheckId: 'smoke', evidence: 'exercise', execution, mode: 'diff-files', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 1, command: 'node smoke.mjs' },
    ],
  });
  for (const execution of ['failure', 'not-run'] as const) {
    const outcome = await runWorkGate({
      item,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      policyHash: '1'.repeat(64),
      snapshot: async () => TREE_SHA,
      check: async () => unsuccessfulEvidenceReport(execution),
    });
    assert.equal(outcome.passed, false, execution);
    assert.match(outcome.reason ?? '', /Nothing exercised this change/);
  }

  const missingExecutionReport: GateReport = {
    ...vacuousReport,
    checks: [
      ...vacuousReport.checks,
      { tool: 'node-test', mode: 'baseline-fingerprint', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node --test' },
    ],
  };
  const withMissingExecution = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => missingExecutionReport,
  });
  assert.equal(withMissingExecution.passed, false);
  assert.match(withMissingExecution.reason ?? '', /Nothing exercised this change/);

  const explicitStaticRunnerReport: GateReport = {
    ...vacuousReport,
    checks: [
      ...vacuousReport.checks,
      { tool: 'node-test', evidence: 'static', mode: 'baseline-fingerprint', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node --test static-only.test.js' },
    ],
  };
  const withExplicitStaticRunner = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => explicitStaticRunnerReport,
  });
  assert.equal(withExplicitStaticRunner.passed, false);
  assert.match(withExplicitStaticRunner.reason ?? '', /Nothing exercised this change/);

  const skippedCustomEvidenceReport: GateReport = {
    ...vacuousReport,
    checks: [
      ...vacuousReport.checks,
      { tool: 'custom', customCheckId: 'smoke', mode: 'baseline-fingerprint', status: 'skip', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node smoke.mjs' },
    ],
  };
  const withSkippedCustomEvidence = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => skippedCustomEvidenceReport,
  });
  assert.equal(withSkippedCustomEvidence.passed, false);
  assert.match(withSkippedCustomEvidence.reason ?? '', /Nothing exercised this change/);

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

  const withRepro = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: '1'.repeat(64),
    snapshot: async () => TREE_SHA,
    check: async () => vacuousReport,
    rerunRepro: async () => ({
      command: ['node', '-e', 'process.exit(0)'],
      exitCode: 0,
      timedOut: false,
      stdoutDigest: 'a'.repeat(64),
      stderrDigest: 'b'.repeat(64),
      baseSha: BASE_SHA,
      isolated: false,
      durationMs: 10,
    }),
  });
  assert.equal(withRepro.passed, true);
  assert.equal(withRepro.proof.treeSha, TREE_SHA);
  assert.equal(withRepro.proof.reproRerun?.exitCode, 0);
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
  const item = sampleItem('/tmp/wt');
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
      checks: [baseCheck],
      models: [advisoryModel],
      modelWarnings: ['Model retry-once (advisory): Quint did not run. Run `svega doctor`.'],
      totalDurationMs: 15,
    }),
    test: async () => ({ mode: 'unit', status: 'pass', execution: { status: 'success' }, exitCode: 0, stderr: '' }),
  });
  assert.equal(passedWithWarning.passed, true);
  assert.equal(passedWithWarning.proof.models?.length, 1);
  assert.equal(passedWithWarning.proof.modelWarnings?.length, 1);

  const suppressionOnlyReport = {
    stack: 'generic' as const,
    worktreeRoot: item.binding.worktreeRoot,
    baseSha: BASE_SHA,
    status: 'pass' as const,
    checks: [{
      tool: 'suppression' as const,
      mode: 'diff-lines' as const,
      status: 'pass' as const,
      durationMs: 1,
      blocking: [],
      suppressedBaselineCount: 0,
      command: 'suppression',
    }],
    totalDurationMs: 5,
  };
  const modelAlone = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash,
    snapshot: async () => 'tree-1',
    check: async () => ({
      ...suppressionOnlyReport,
      models: [{ ...advisoryModel, solverStatus: 'pass' }],
    }),
  });
  assert.equal(modelAlone.passed, false);
  assert.match(modelAlone.reason ?? '', /Nothing exercised this change/);
  assert.equal(modelAlone.failure.models?.[0]?.solverStatus, 'pass');

  const unexecutedModel = await runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash,
    snapshot: async () => 'tree-1',
    check: async () => ({
      ...suppressionOnlyReport,
      models: [advisoryModel],
    }),
  });
  assert.equal(unexecutedModel.passed, false);
  assert.match(unexecutedModel.reason ?? '', /Nothing exercised this change/);
});
