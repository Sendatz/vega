import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { initCommittedGitRepo } from '../cli-test-runner.test.fixture.js';
import { tryResolveLooseHeadSync } from '../core/git.js';
import type { ModeBudget, TestBudgetPlan } from '../types.js';
import { runGenericTest } from './generic.js';
import { runTsJsTest } from './ts-js.js';

async function createRepoFixture(t: TestContext, files: Readonly<Record<string, string>>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-node-budget-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const cache = join(root, 'cache');
  await Promise.all([mkdir(repo), mkdir(cache)]);
  initCommittedGitRepo(repo, files, 'Initial fixture');
  const baseSha = tryResolveLooseHeadSync(repo);
  assert.ok(baseSha !== undefined);
  return { root, repo, cache, baseSha };
}

function makePlan(budget: ModeBudget, baseSha?: string): TestBudgetPlan {
  return {
    mode: 'unit',
    budget,
    explicit: true,
    ...(baseSha === undefined ? {} : { baseSha }),
  };
}

test('configured direct node --test and native fallback produce identical observed budget telemetry and mock-timer zero cost', async (t) => {
  const testCode = [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'test("virtual timer is free", (t) => {',
    '  t.mock.timers.enable({ apis: ["setTimeout"] });',
    '  let fired = false;',
    '  setTimeout(() => { fired = true; }, 10_000);',
    '  t.mock.timers.tick(10_000);',
    '  assert.equal(fired, true);',
    '});',
    'test("parent with nested subtest", async (t) => {',
    '  await t.test("nested leaf", () => { assert.equal(2 + 2, 4); });',
    '});',
    'test.skip("skipped case", () => {});',
    'test.todo("todo case", () => {});',
    '',
  ].join('\n');

  const { repo, cache, baseSha } = await createRepoFixture(t, {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module' }),
    'math.test.mjs': testCode,
  });

  const plan = makePlan({
    adapter: 'node-test',
    require: {
      cases: 'observed',
      spawnAttempts: 'observed',
      workerStarts: 'observed',
      realTimerRequests: 'observed',
      requestedDelayMs: 'observed',
      blockingWaits: 'observed',
      networkAttempts: 'observed',
    },
    unit: {
      cases: 16,
      sourceBytes: 65536,
      spawnAttempts: 0,
      workerStarts: 0,
      realTimerRequests: 0,
      requestedDelayMs: 0,
      blockingWaits: 0,
      networkAttempts: 0,
    },
  }, baseSha);

  const genericRes = await runGenericTest({
    worktreeRoot: repo,
    cacheRoot: cache,
    mode: 'unit',
    trustStatus: 'trusted',
    spec: { command: 'node --test' },
    budgetPlan: plan,
  });
  const nativeRes = await runTsJsTest({
    worktreeRoot: repo,
    cacheRoot: cache,
    mode: 'unit',
    budgetPlan: plan,
  });

  for (const res of [genericRes, nativeRes]) {
    assert.equal(res.status, 'pass', res.stderr);
    assert.equal(res.exitCode, 0);
    assert.equal(res.budget?.observed, true);
    assert.equal(res.budget?.decision.kind, 'pass');
    assert.equal(res.budget?.totalUnits, 1);
    assert.equal(res.budget?.totalCases, 5);
    assert.equal(res.execution?.status, 'success');
    assert.equal(res.execution?.passed, 3);
    assert.equal(res.execution?.skipped, 2);
  }
  if (genericRes.budget?.decision.kind === 'pass' && nativeRes.budget?.decision.kind === 'pass') {
    assert.equal(genericRes.budget.decision.evidenceDigest, nativeRes.budget.decision.evidenceDigest);
  }
});

test('catches synchronous spawn through helper with caller location and prevents execution when enforced', async (t) => {
  const { root, repo, cache, baseSha } = await createRepoFixture(t, {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module' }),
    'helper.mjs': [
      'import { spawnSync } from "node:child_process";',
      'export function touchViaSubprocess(marker) {',
      '  spawnSync(process.execPath, ["-e", "require(\\"node:fs\\").writeFileSync(process.argv[1], \\"ran\\")", marker]);',
      '}',
      '',
    ].join('\n'),
    'unit.test.mjs': [
      'import test from "node:test";',
      'import { touchViaSubprocess } from "./helper.mjs";',
      'test("calls helper", () => {',
      '  touchViaSubprocess(process.env.MARKER_PATH);',
      '});',
      '',
    ].join('\n'),
  });

  const observedMarker = join(root, 'observed.marker');
  const observedRes = await runTsJsTest({
    worktreeRoot: repo,
    cacheRoot: cache,
    mode: 'unit',
    env: { ...process.env, MARKER_PATH: observedMarker },
    budgetPlan: makePlan({
      adapter: 'node-test',
      require: { spawnAttempts: 'observed' },
      unit: { spawnAttempts: 0 },
    }, baseSha),
  });
  assert.equal(observedRes.status, 'fail');
  assert.equal(observedRes.exitCode, 1);
  assert.equal(observedRes.budget?.decision.kind, 'violation');
  assert.match(observedRes.stderr, /helper\.mjs:3/);

  const enforcedMarker = join(root, 'enforced.marker');
  const enforcedRes = await runTsJsTest({
    worktreeRoot: repo,
    cacheRoot: cache,
    mode: 'unit',
    env: { ...process.env, MARKER_PATH: enforcedMarker },
    budgetPlan: makePlan({
      adapter: 'node-test',
      require: { spawnAttempts: 'enforced' },
      unit: { spawnAttempts: 0 },
    }, baseSha),
  });
  assert.equal(enforcedRes.status, 'fail');
  assert.equal(existsSync(enforcedMarker), false);
});

test('charges unreferenced timers, orphan import setup, worker threads, blocking waits, sockets, and nested shell descendants', async (t) => {
  const { repo, cache, baseSha } = await createRepoFixture(t, {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module' }),
    'orphan-setup.mjs': [
      'const h = setTimeout(() => {}, 4500);',
      'h.unref();',
      'clearTimeout(h);',
      '',
    ].join('\n'),
    'effects.test.mjs': [
      'import "./orphan-setup.mjs";',
      'import { spawnSync } from "node:child_process";',
      'import { Worker } from "node:worker_threads";',
      'import net from "node:net";',
      'import test from "node:test";',
      'test("triggers monitored effects", async () => {',
      '  const sab = new SharedArrayBuffer(4);',
      '  const arr = new Int32Array(sab);',
      '  Atomics.wait(arr, 0, 1, 25);',
      '  const w = new Worker("const { parentPort } = require(\\"node:worker_threads\\"); parentPort.postMessage(1);", { eval: true });',
      '  await new Promise((r) => w.once("exit", r));',
      '  const sock = new net.Socket();',
      '  sock.on("error", () => {});',
      '  sock.connect(9, "127.0.0.1");',
      '  sock.destroy();',
      '  spawnSync("/bin/sh", ["-c", `${process.execPath} -e "const t = setTimeout(() => {}, 800); t.unref(); clearTimeout(t);"`]);',
      '});',
      '',
    ].join('\n'),
  });

  const res = await runTsJsTest({
    worktreeRoot: repo,
    cacheRoot: cache,
    mode: 'unit',
    budgetPlan: makePlan({
      adapter: 'node-test',
      unit: {
        spawnAttempts: 0,
        workerStarts: 0,
        realTimerRequests: 0,
        requestedDelayMs: 0,
        blockingWaits: 0,
        networkAttempts: 0,
      },
    }, baseSha),
  });

  assert.equal(res.status, 'fail');
  assert.equal(res.budget?.decision.kind, 'violation');
  if (res.budget?.decision.kind === 'violation') {
    const rules = new Set(res.budget.decision.findings.map((f) => f.ruleId));
    for (const expected of [
      'test-budget/spawnAttempts',
      'test-budget/workerStarts',
      'test-budget/realTimerRequests',
      'test-budget/requestedDelayMs',
      'test-budget/blockingWaits',
      'test-budget/networkAttempts',
    ]) {
      assert.ok(rules.has(expected), `missing finding ${expected} in ${[...rules].join(', ')}`);
    }
    const delayFinding = res.budget.decision.findings.find((f) => f.ruleId === 'test-budget/requestedDelayMs');
    assert.match(delayFinding?.message ?? '', /observed 5325/);
  }
});

test('rejects forged stdout in empty test files and marks aborted reporter streams or opaque npm test wrappers incomplete', async (t) => {
  const { repo, cache, baseSha } = await createRepoFixture(t, {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module' }),
    'forged.test.mjs': 'process.stdout.write("TAP version 13\\n1..1\\nok 1 - forged\\n# tests 1\\n# pass 1\\n# fail 0\\n");\n',
  });

  const forgedRes = await runTsJsTest({
    worktreeRoot: repo,
    cacheRoot: cache,
    mode: 'unit',
    file: 'forged.test.mjs',
    budgetPlan: makePlan({ adapter: 'node-test', require: { cases: 'observed' } }, baseSha),
  });
  assert.equal(forgedRes.budget?.totalCases, 0);
  assert.equal(forgedRes.execution?.status, 'unknown');
  assert.equal(forgedRes.execution?.passed, 0);

  await writeFile(
    join(repo, 'package.json'),
    JSON.stringify({ name: 'fixture', type: 'module', scripts: { test: 'echo "Tests: 1 passed, 1 total"' } }),
  );
  const opaqueRes = await runGenericTest({
    worktreeRoot: repo,
    cacheRoot: cache,
    mode: 'unit',
    trustStatus: 'trusted',
    spec: { command: 'npm test' },
    budgetPlan: makePlan({
      adapter: 'node-test',
      require: { spawnAttempts: 'observed' },
    }, baseSha),
  });
  assert.equal(opaqueRes.status, 'fail');
  assert.equal(opaqueRes.exitCode, 1);
  assert.equal(opaqueRes.budget?.observed, false);
  assert.equal(opaqueRes.budget?.decision.kind, 'incomplete');
  assert.match(opaqueRes.stderr, /cannot be certified by required adapter "node-test"/);

  await writeFile(join(repo, 'aborted.test.mjs'), 'import test from "node:test"; test("aborts", () => { process.kill(process.pid, "SIGKILL"); });\n');
  const killedRes = await runTsJsTest({
    worktreeRoot: repo,
    cacheRoot: cache,
    mode: 'unit',
    file: 'aborted.test.mjs',
    budgetPlan: makePlan({ adapter: 'node-test', require: { cases: 'observed' } }, baseSha),
  });
  assert.equal(killedRes.status, 'fail');
  assert.equal(killedRes.budget?.decision.kind, 'incomplete');
});

test('maps NodeNext compiled dist test files back to tracked src units for both implicit and explicit execution', async (t) => {
  const { repo, cache, baseSha } = await createRepoFixture(t, {
    'package.json': JSON.stringify({ name: 'nodenext-fixture', type: 'module' }),
    'src/math.ts': 'export const double = (n: number): number => n * 2;\n',
    'src/math.test.ts': [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { double } from "./math.js";',
      'test("doubles input", () => { assert.equal(double(21), 42); });',
      '',
    ].join('\n'),
  });
  await mkdir(join(repo, 'dist'), { recursive: true });
  await writeFile(join(repo, 'dist', 'math.js'), 'export const double = (n) => n * 2;\n');
  await writeFile(
    join(repo, 'dist', 'math.test.js'),
    'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { double } from "./math.js";\ntest("doubles input", () => { assert.equal(double(21), 42); });\n',
  );

  const plan = makePlan({
    adapter: 'node-test',
    require: { cases: 'observed', spawnAttempts: 'observed' },
    unit: { cases: 8, spawnAttempts: 0 },
  }, baseSha);

  const implicitRes = await runTsJsTest({
    worktreeRoot: repo,
    cacheRoot: cache,
    mode: 'unit',
    budgetPlan: plan,
  });
  assert.equal(implicitRes.status, 'pass', implicitRes.stderr);
  assert.equal(implicitRes.budget?.decision.kind, 'pass');
  assert.equal(implicitRes.budget?.totalUnits, 1);
  assert.equal(implicitRes.budget?.totalCases, 1);

  const explicitDistRes = await runGenericTest({
    worktreeRoot: repo,
    cacheRoot: cache,
    mode: 'unit',
    trustStatus: 'trusted',
    spec: { command: 'node --test dist/math.test.js' },
    budgetPlan: plan,
  });
  assert.equal(explicitDistRes.status, 'pass', explicitDistRes.stderr);
  assert.equal(explicitDistRes.budget?.decision.kind, 'pass');
  assert.equal(explicitDistRes.budget?.totalUnits, 1);
  assert.equal(explicitDistRes.budget?.totalCases, 1);
});
