import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from './cli-main.js';
import { initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { tryResolveLooseHeadSync } from './core/git.js';
import { createTestBudgetReceipt, verifyTestBudgetReceipt } from './core/test-budget-receipt.js';
import { runObservedNodeTestPlan } from './runners/test-budget-node.js';
import type { TestBudgetModeReceipt, TestBudgetPlan } from './types.js';

async function invokeCliJson(argv: readonly string[], cwd: string, home: string, cacheDir: string) {
  let out = '';
  let err = '';
  const code = await runCli(argv, {
    cwd,
    stdout: (s) => { out += s; },
    stderr: (s) => { err += s; },
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      SVEGA_CACHE_DIR: cacheDir,
    },
  });
  return { code, out: out.trim(), err: err.trim() };
}

async function createCliAffectedFixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-cli-affected-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const cache = join(root, 'cache');
  await Promise.all([mkdir(repo), mkdir(home), mkdir(cache)]);

  initCommittedGitRepo(repo, {
    'package.json': JSON.stringify({ name: 'affected-cli-fixture', type: 'module' }),
    '.svega.json': JSON.stringify({
      policyPreset: 'standard',
      testBudget: {
        version: 1,
        modes: {
          unit: {
            adapter: 'node-test',
            require: {
              cases: 'observed',
              spawnAttempts: 'observed',
              realTimerRequests: 'observed',
            },
            unit: {
              cases: 16,
              sourceBytes: 65_536,
              spawnAttempts: 0,
              realTimerRequests: 0,
            },
          },
        },
      },
    }),
    'src/alpha.mjs': 'export const alpha = () => "alpha";\n',
    'src/alpha.test.mjs': [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { alpha } from "./alpha.mjs";',
      'test("alpha returns alpha", () => { assert.equal(alpha(), "alpha"); });',
      '',
    ].join('\n'),
    'src/beta.mjs': 'export const beta = () => "beta";\n',
    'src/beta.test.mjs': [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { beta } from "./beta.mjs";',
      'test("beta returns beta", () => { assert.equal(beta(), "beta"); });',
      '',
    ].join('\n'),
  }, 'Initial repo with two units');

  const baseSha = tryResolveLooseHeadSync(repo);
  assert.ok(baseSha !== undefined);
  return { root, repo, home, cache, baseSha };
}

test('svega test --affected handles empty diff without fake execution proof, runs exact affected subset, and rejects invalid flag combinations', async (t) => {
  const { repo, home, cache } = await createCliAffectedFixture(t);

  const badCombo = await invokeCliJson(['test', '--mode', 'unit', '--affected', '--file', 'src/alpha.test.mjs', '--json'], repo, home, cache);
  assert.notEqual(badCombo.code, 0);

  const badBase = await invokeCliJson(['test', '--mode', 'unit', '--base', 'HEAD', '--json'], repo, home, cache);
  assert.notEqual(badBase.code, 0);

  const emptyRun = await invokeCliJson(['test', '--mode', 'unit', '--affected', '--json'], repo, home, cache);
  assert.equal(emptyRun.code, 0, emptyRun.err || emptyRun.out);
  const emptyJson = JSON.parse(emptyRun.out) as {
    readonly status: string;
    readonly execution: { readonly status: string; readonly passed: number };
    readonly impact: { readonly mode: string; readonly selectedUnits: readonly string[] };
    readonly budget: { readonly decision: { readonly kind: string; readonly scope: string } };
  };
  assert.equal(emptyJson.status, 'pass');
  assert.equal(emptyJson.execution.status, 'skipped');
  assert.equal(emptyJson.execution.passed, 0);
  assert.equal(emptyJson.impact.mode, 'empty');
  assert.deepEqual(emptyJson.impact.selectedUnits, []);
  assert.equal(emptyJson.budget.decision.scope, 'affected');

  await writeFile(join(repo, 'src/alpha.mjs'), 'export const alpha = () => "alpha";\nexport const extra = 1;\n');
  const subsetRun = await invokeCliJson(['test', '--mode', 'unit', '--affected', '--json'], repo, home, cache);
  assert.equal(subsetRun.code, 0, subsetRun.err || subsetRun.out);
  const subsetJson = JSON.parse(subsetRun.out) as {
    readonly status: string;
    readonly execution: { readonly status: string; readonly passed: number };
    readonly impact: { readonly mode: string; readonly selectedUnits: readonly string[] };
    readonly budget: { readonly totalUnits: number; readonly totalCases: number; readonly decision: { readonly kind: string; readonly scope: string; readonly evidenceDigest: string } };
  };
  assert.equal(subsetJson.status, 'pass');
  assert.equal(subsetJson.execution.status, 'success');
  assert.equal(subsetJson.execution.passed, 1);
  assert.equal(subsetJson.impact.mode, 'subset');
  assert.deepEqual(subsetJson.impact.selectedUnits, ['src/alpha.test.mjs']);
  assert.equal(subsetJson.budget.totalUnits, 1);
  assert.equal(subsetJson.budget.totalCases, 1);
  assert.equal(subsetJson.budget.decision.kind, 'pass');
  assert.equal(subsetJson.budget.decision.scope, 'affected');

  assert.throws(() => createTestBudgetReceipt({
    policyDigest: 'a'.repeat(64),
    baseSha: '1'.repeat(40),
    headSha: '2'.repeat(40),
    trunkSha: '3'.repeat(40),
    candidateTreeSha: '4'.repeat(40),
    ownerId: 'Owner',
    verifierId: 'Reviewer',
    modes: {
      unit: {
        adapter: 'node-test',
        coverage: 'observed',
        scope: subsetJson.budget.decision.scope as unknown as TestBudgetModeReceipt['scope'],
        evidenceDigest: subsetJson.budget.decision.evidenceDigest,
        decision: 'pass',
        totalUnits: 1,
        totalCases: 1,
      },
    },
  }));

  const forgedAffectedReceipt = {
    schema: 'svega-test-budget-receipt-v1',
    version: 1,
    policyDigest: 'a'.repeat(64),
    baseSha: '1'.repeat(40),
    headSha: '2'.repeat(40),
    trunkSha: '3'.repeat(40),
    candidateTreeSha: '4'.repeat(40),
    ownerId: 'Owner',
    verifierId: 'Reviewer',
    issuedAt: '2026-12-18T00:00:00.000Z',
    receiptDigest: 'b'.repeat(64),
    modes: {
      unit: {
        adapter: 'node-test',
        coverage: 'observed',
        scope: 'affected',
        evidenceDigest: subsetJson.budget.decision.evidenceDigest,
        decision: 'pass',
        totalUnits: 1,
      },
    },
  };
  const verifyForged = verifyTestBudgetReceipt(forgedAffectedReceipt, {
    baseSha: '1'.repeat(40),
    headSha: '2'.repeat(40),
    trunkSha: '3'.repeat(40),
    candidateTreeSha: '4'.repeat(40),
    policyDigest: 'a'.repeat(64),
    requiredModes: {},
  });
  assert.equal(verifyForged.valid, false);
});

test('runObservedNodeTestPlan produces bit-for-bit identical budget verdicts and digests at concurrency=1 and concurrency=4', async (t) => {
  const { repo, cache, baseSha } = await createCliAffectedFixture(t);
  await writeFile(join(repo, 'src/gamma.test.mjs'), [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'test("gamma case 1", () => { assert.equal(10 + 10, 20); });',
    'test("gamma case 2", () => { assert.equal(20 + 20, 40); });',
    'test("gamma case 3", () => { assert.equal(30 + 30, 60); });',
    '',
  ].join('\n'));

  const plan: TestBudgetPlan = {
    mode: 'unit',
    explicit: true,
    baseSha,
    budget: {
      adapter: 'node-test',
      require: {
        cases: 'observed',
        spawnAttempts: 'observed',
        realTimerRequests: 'observed',
      },
      unit: {
        cases: 16,
        sourceBytes: 65_536,
        spawnAttempts: 0,
        realTimerRequests: 0,
      },
    },
  };

  const serialScratch = join(cache, 'serial');
  const parallelScratch = join(cache, 'parallel');
  await Promise.all([mkdir(serialScratch), mkdir(parallelScratch)]);

  const serial = await runObservedNodeTestPlan({
    worktreeRoot: repo,
    scratchDir: serialScratch,
    executable: process.execPath,
    nodeArgs: ['--test'],
    explicitFiles: [],
    stdoutReporter: 'tap',
    env: { ...process.env, NODE_OPTIONS: undefined },
    plan,
    concurrency: 1,
  });

  const parallel = await runObservedNodeTestPlan({
    worktreeRoot: repo,
    scratchDir: parallelScratch,
    executable: process.execPath,
    nodeArgs: ['--test'],
    explicitFiles: [],
    stdoutReporter: 'tap',
    env: { ...process.env, NODE_OPTIONS: undefined },
    plan,
    concurrency: 4,
  });

  assert.equal(serial.exitCode, 0, serial.stderr);
  assert.equal(parallel.exitCode, 0, parallel.stderr);
  assert.deepEqual(serial.execution, parallel.execution);
  assert.deepEqual(serial.budget, parallel.budget);
});
