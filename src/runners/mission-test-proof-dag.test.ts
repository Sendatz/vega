import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mergePolicyPacks } from '../core/policy-pack.js';
import { withAmbientEnv } from '../core/signing-env.js';
import { runMission } from './mission.js';
import { initMinimalBaseRepo, isolatedGitEnv, routing, tap } from './mission-test-proof.test.fixture.js';

test('blocks a skipped parent from launching its child while a sibling still completes', async (t) => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'svega-test-proof-dag-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repoRoot = join(directory, 'repo');
  const cacheRoot = join(directory, 'cache');
  initMinimalBaseRepo(repoRoot);
  const policy = mergePolicyPacks([], { overlay: { tests: { unit: { command: 'node --test' } } } });
  const started: string[] = [];
  const reviews: string[] = [];
  const workspaces = new Map<string, string>();
  const jobs = ['parent', 'child', 'sibling'];
  const outcome = await withAmbientEnv(isolatedGitEnv, () => runMission({
    repoRoot, cacheRoot, routing, policy, maxFixRounds: 0, parallel: 1,
    jobs: jobs.map((id) => ({ id, role: 'implement', prompt: `Work on job ${id}.` })),
    jobPaths: Object.fromEntries(jobs.map((id) => [id, [`${id}.js`]])), jobDependencies: { child: ['parent'] },
    gateVerifier: async () => ({ passed: true }),
    runTestMode: async (cwd) => ({ exitCode: 0, stdout: workspaces.get(cwd) === 'parent' ? '' : tap, stderr: '' }),
    executor: async ({ command, cwd, stdin }) => {
      if (command === 'codex') {
        const id = jobs.find((value) => (stdin ?? '').includes(`Work on job ${value}.`));
        assert.ok(id);
        started.push(id);
        workspaces.set(cwd, id);
        await writeFile(join(cwd, `${id}.js`), `${id}\n`);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      reviews.push(workspaces.get(cwd) ?? 'unknown');
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Reviewed' }), stderr: '' };
    },
  }));
  assert.deepEqual(started.sort(), ['parent', 'sibling']);
  assert.deepEqual(reviews, ['sibling']);
  assert.deepEqual(outcome.jobs.map(({ jobId, verdict }) => [jobId, verdict]), [
    ['parent', 'escalate'], ['child', 'escalate'], ['sibling', 'approve'],
  ]);
  assert.equal(await readFile(join(repoRoot, 'tracked.txt'), 'utf8'), 'base\n');
});
