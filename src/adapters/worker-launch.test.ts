import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveExecutionRoute, type OrchestratorStatus, type WorkerLaunch } from './orchestrators.js';

const env = { SVEGA_CACHE_DIR: '/synthetic/cache' };
const activeEnv = { ...env, ORCA_TERMINAL_HANDLE: 'synthetic' };
const t3: OrchestratorStatus = { kind: 't3', available: true, path: '/synthetic/t3' };
const orca: OrchestratorStatus = { kind: 'orca', available: true, path: '/synthetic/orca' };
const noOrca: OrchestratorStatus = { kind: 'orca', available: false };
const companions = [{ name: 'orchestration', installed: true, path: '/synthetic/SKILL.md' }] as const;
const matrix = [env, activeEnv].flatMap((sessionEnv) =>
  [[t3, orca], [t3, noOrca], [orca], [noOrca]].map((orchestrators) => ({ env: sessionEnv, orchestrators, companions })));

test('auto worker launch is identical to an omitted option', () => {
  for (const options of matrix) {
    assert.equal(
      JSON.stringify(resolveExecutionRoute({ ...options, workerLaunch: 'auto' })),
      JSON.stringify(resolveExecutionRoute(options)),
    );
  }
  assert.equal(resolveExecutionRoute({ orchestrators: [t3, orca], env, workerLaunch: 'auto' }).orchestrator, 't3');
});

test('orca worker launch selects only Orca or fails', () => {
  for (const options of matrix) {
    const active = options.env === activeEnv;
    const resolveOrca = () => resolveExecutionRoute({ ...options, workerLaunch: 'orca' });
    if (!active && !options.orchestrators.includes(orca)) {
      assert.throws(resolveOrca, /workerLaunch 'orca' requires/);
      continue;
    }
    const route = resolveOrca();
    assert.equal(route.orchestrator, 'orca');
    assert.equal(route.recommendedMode, 'orchestrator-native');
    assert.equal(route.activeSession, active);
    assert.deepEqual(route.companionSkill, { name: 'orchestration', path: '/synthetic/SKILL.md' });
    assert.match(route.spawn, /^Read \/synthetic\/SKILL\.md\./);
  }
});

test('direct worker launch bypasses external orchestration', () => {
  for (const options of matrix) {
    const { spawn, ...route } = resolveExecutionRoute({ ...options, workerLaunch: 'direct' });
    assert.deepEqual(route, {
      recommendedMode: 'direct',
      orchestrator: 'git-worktree',
      activeSession: false,
      worktreeOwnership: 'vega',
      shellCliDispatch: 'explicit-direct',
    });
    assert.equal(spawn, 'Use the assigned task worktree for each item. Run the assigned harness with the exact assigned model as a noninteractive command, passing the task via stdin. Collect bounded results in one batch. Get a distinct independent review of each result. If the harness or model is unavailable, stop.');
  }
});

test('invalid runtime worker launch values are rejected', () => {
  for (const value of ['', 'Direct', 't3', null, 1]) {
    assert.throws(
      () => resolveExecutionRoute({ orchestrators: [orca], env, workerLaunch: value as WorkerLaunch }),
      /Invalid workerLaunch/,
    );
  }
});
