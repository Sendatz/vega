import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { checkOutLinkCommit, hermeticGitEnv } from '../cli-test-runner.test.fixture.js';
import { loadExtensionsConfig, resolveRepoExtensions } from '../core/extensions.js';
import { execGit, tryExecGitSyncInProcess } from '../core/git.js';
import { mergePolicyPacks } from '../core/policy-pack.js';
import { prepareMission, runMission } from './mission.js';
import {
  enterAutonomousLoopGitEnv, fixture, leaveAutonomousLoopGitEnv,
  missionJobs, passingMissionVerification, routing, scheduledExecutor,
} from './autonomous-loop.test.fixture.js';

before(() => enterAutonomousLoopGitEnv());
after(() => leaveAutonomousLoopGitEnv());

test('reports required mission procedures missing when their files are unavailable or escape their roots', async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const packDir = join(cacheRoot, 'pack');
  const outside = join(cacheRoot, 'outside.md');
  await mkdir(packDir, { recursive: true });
  await writeFile(outside, 'Content outside both procedure roots.\n');
  assert.equal(tryExecGitSyncInProcess(repoRoot, ['config', 'core.symlinks', 'true'], {
    PATH: process.env.PATH ?? process.env.Path, ...hermeticGitEnv,
  }), '');
  await symlink(outside, join(repoRoot, 'BUILD.md'));
  await symlink('..', join(packDir, 'redirect'));
  await execGit(repoRoot, ['add', 'BUILD.md']);
  await execGit(repoRoot, ['commit', '-qm', 'Link a procedure']);
  const policy = mergePolicyPacks([{
    source: 'fixture:procedures', packDir,
    manifest: {
      version: 1, id: 'procedures', name: 'Procedures', scope: 'team',
      skills: [
        { id: 'verify', path: 'redirect/outside.md', stage: 'pre-pr', required: true },
        { id: 'absent', path: 'ABSENT.md', stage: 'any', required: true },
      ],
      conventions: [{ id: 'style', path: 'redirect/outside.md', stage: 'any' }],
    },
  }]);
  const extensionsFile = join(cacheRoot, 'extensions.json');
  await writeFile(extensionsFile, JSON.stringify({
    version: 1, workflows: [], conventions: [],
    skills: [
      { id: 'build', path: join(repoRoot, 'BUILD.md'), stage: 'pre-build', required: true },
      { id: 'configured', path: outside, stage: 'pre-build', required: true,
        origin: { packId: 'procedures', scope: 'team', packDir: cacheRoot } },
    ],
  }));
  const extensions = resolveRepoExtensions(repoRoot, loadExtensionsConfig(extensionsFile));
  const linkedCheckout = join(cacheRoot, 'linked');
  if (process.platform === 'win32') {
    checkOutLinkCommit(repoRoot, linkedCheckout, 'linked', (await execGit(repoRoot, ['rev-parse', 'HEAD'])).trim());
    await symlink(outside, join(linkedCheckout, 'BUILD.md'));
  }
  const { jobs: [job] } = await prepareMission({
    repoRoot, cacheRoot, routing, policy, extensions,
    ...(process.platform === 'win32'
      ? { executionMode: 'orchestrator-native', jobs: missionJobs.map((entry) => ({ ...entry, worktree: linkedCheckout })) }
      : { jobs: missionJobs }),
  });
  assert.ok(job);
  assert.match(job.builderPrompt, /Skill build \[pre-build, required\]: missing or unreadable/);
  assert.match(job.builderPrompt, /Skill configured \[pre-build, required\]: missing or unreadable/);
  assert.match(job.verifierPrompt, /Skill verify \[pre-pr, required\]: missing or unreadable/);
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Skill absent \[any, required\]: missing or unreadable/);
    assert.match(prompt, /Convention style \[any\]: missing or unreadable/);
    assert.doesNotMatch(prompt, /Content outside both procedure roots/);
    assert.match(prompt, /Report any missing or unreadable required procedure as missing and leave it incomplete/);
  }
});

test('serializes respelled and unsafe path scopes through the mission runner', { timeout: 30000 }, async (t) => {
  const { repoRoot, cacheRoot } = await fixture(t);
  const ids = ['a', 'b', 'c'];
  const log: string[] = [];
  const peak = { value: 0 };
  const report = await runMission({
    repoRoot, cacheRoot, routing, parallel: 3, maxFixRounds: 0,
    jobs: ids.map((id) => ({ id, role: 'implement', prompt: `Change for ${id}.` })),
    jobDependencies: {},
    jobPaths: { a: ['src/./shared.ts'], b: ['src/shared.ts'], c: ['docs/../src/shared.ts'] },
    gateVerifier: async () => passingMissionVerification(),
    executor: scheduledExecutor(ids, new Set(), log, new Set(), peak),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(log, ids.flatMap((id) => [`start ${id}`, `reviewed ${id}`]));
  assert.equal(peak.value, 1);
});
