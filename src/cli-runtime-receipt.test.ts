import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { WorkItem } from './types.js';
import { isGateRuntimeReceipt } from './core/gate-runtime-receipt.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { defaultWorkStorePath, loadWorkStore, workArtifactsDir } from './core/work.js';
import type { GateOutcome } from './core/work.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

test('task run-checks attaches runtime receipts to failed and passing CLI evidence', async (t) => {
  const fx = makeFixture(t, { 'app.js': 'export const value = 1;\n' });
  const offlineEnv = envWithoutGh(fx.env, fx.root);
  const expectedBaseSha = fx.git(fx.repo, 'rev-parse', 'HEAD');

  for (const scenario of [
    { id: 'task-1', source: 'export const value = ;\n', passed: false },
    { id: 'task-2', source: 'export const value = 2;\n', passed: true },
  ]) {
    const added = await fx.run(['task', 'add', `Receipt ${scenario.id}`, '--bug', '--owner', 'implementer'], { env: offlineEnv });
    assert.equal(added.code, 0, `${added.stdout}\n${added.stderr}`);
    const reproduced = await fx.run([
      'task', 'reproduce', scenario.id, '--', process.execPath, '--test-reporter=tap', '--input-type=module', '-e',
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('app value is 2', async () => { assert.equal((await import('./app.js')).value, 2); });",
    ], { env: offlineEnv });
    assert.equal(reproduced.code, 0, `${reproduced.stdout}\n${reproduced.stderr}`);

    const beforeGate = await loadWorkStore(defaultWorkStorePath(fx.stateDir()));
    const item = beforeGate.items.find((entry) => entry.id === scenario.id);
    assert.ok(item);
    const worktree = item.binding.worktreeRoot;
    writeFileSync(join(worktree, 'app.js'), scenario.source);
    assert.notEqual(tryCommitAllLooseSync(worktree, { message: `change for ${scenario.id}` }), undefined);
    const headSha = fx.git(worktree, 'rev-parse', 'HEAD');

    const result = await fx.run(['task', 'run-checks', scenario.id, '--json'], { env: offlineEnv });
    assert.equal(result.code, scenario.passed ? 0 : 1, `${result.stdout}\n${result.stderr}`);
    const cliOutput = JSON.parse(result.stdout) as { readonly item: WorkItem; readonly outcome: GateOutcome };
    assert.equal(cliOutput.outcome.passed, scenario.passed);
    const runtime = cliOutput.outcome.passed
      ? cliOutput.outcome.proof.runtime
      : cliOutput.outcome.failure.runtime;
    assert.ok(runtime);
    assert.equal(isGateRuntimeReceipt(runtime), true);
    assert.deepEqual([runtime.baseSha, runtime.headSha], [expectedBaseSha, headSha]);
    assert.equal(fx.git(worktree, 'merge-base', headSha, 'main'), runtime.baseSha);
    assert.match(runtime.policyHash, /^[a-f0-9]{64}$/);
    assert.equal(runtime.checkPolicyHash, runtime.policyHash);
    assert.deepEqual(cliOutput.item.history.at(-1)?.runtime, runtime);

    const storeAfter = await loadWorkStore(defaultWorkStorePath(fx.stateDir()));
    const savedItem = storeAfter.items.find((entry) => entry.id === scenario.id);
    assert.ok(savedItem);
    const savedRuntime = savedItem.history.at(-1)?.runtime;
    assert.deepEqual(savedRuntime, runtime);
    if (savedItem.stage === 'checks-passed') assert.deepEqual(savedItem.gate.runtime, runtime);
    else if (savedItem.stage === 'in-progress') assert.deepEqual(savedItem.lastGate?.runtime, runtime);
    else assert.fail(`Unexpected task stage ${savedItem.stage}`);

    const gateEvidence = JSON.parse(readFileSync(join(workArtifactsDir(fx.stateDir(), scenario.id), 'gate.json'), 'utf8')) as GateOutcome;
    const evidenceRuntime = gateEvidence.passed ? gateEvidence.proof.runtime : gateEvidence.failure.runtime;
    assert.deepEqual(evidenceRuntime, runtime);
    assert.deepEqual(evidenceRuntime?.bundledSkills, runtime.bundledSkills);
  }
});
