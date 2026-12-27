import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { hermeticGitEnv, initCommittedGitRepo } from '../cli-test-runner.test.fixture.js';
import type { AgentRoutingConfig } from '../core/agent-router.js';
import { withAmbientEnv } from '../core/signing-env.js';
import { prepareMission, type PreparedMissionRun } from './mission.js';

const isolatedGitEnv: NodeJS.ProcessEnv = { ...process.env, ...hermeticGitEnv };

const routing: AgentRoutingConfig = {
  version: 1,
  targets: [{ id: 'builder', harness: 'codex' }, { id: 'reviewer', harness: 'claude' }],
  strategy: { kind: 'by-role', roles: { implement: 'builder', review: 'reviewer' }, fallback: 'builder' },
};

let root = '';
let repoRoot = '';

before(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), 'svega-mission-cache-'));
  repoRoot = join(root, 'repo');
  await mkdir(repoRoot);
  initCommittedGitRepo(repoRoot, { 'README.md': 'base\n' }, 'Base');
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

function prepare(cacheRoot: string): Promise<PreparedMissionRun> {
  return withAmbientEnv(isolatedGitEnv, () => prepareMission({
    repoRoot, cacheRoot, routing, jobs: [{ id: 'work', role: 'implement' }],
  }));
}

async function entries(): Promise<string[]> {
  return (await readdir(root, { recursive: true })).sort();
}

async function assertRefusedWithoutWrites(cacheRoot: string, messageStart: string): Promise<void> {
  const initial = await entries();
  await assert.rejects(prepare(cacheRoot), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.startsWith(messageStart), error.message);
    return true;
  });
  assert.deepEqual(await entries(), initial);
}

const markers = [
  { title: 'prepareMission refuses a checkout marker in only the runs folder', marker: ['cache', 'runs'], refused: ['runs'] },
  { title: 'prepareMission refuses a checkout marker in only the worktrees folder', marker: ['cache', 'worktrees'], refused: ['worktrees'] },
  { title: 'prepareMission refuses a checkout marker in the shared cache root', marker: ['cache'], refused: [] },
  { title: 'prepareMission refuses a checkout marker above the shared cache root', marker: [], refused: [] },
];

for (const { title, marker, refused } of markers) {
  test(title, async () => {
    const directory = await mkdtemp(join(root, 'case-'));
    const cacheRoot = join(directory, 'cache');
    const marked = join(directory, ...marker);
    await mkdir(marked, { recursive: true });
    await writeFile(join(marked, '.git'), 'gitdir: absent\n');
    await assertRefusedWithoutWrites(cacheRoot,
      `Mission cache directory must be outside Git worktrees: ${join(cacheRoot, ...refused)}`);
  });
}

const redirections = [
  { title: 'prepareMission refuses a redirected runs folder', folder: 'runs' },
  { title: 'prepareMission refuses a redirected worktrees folder', folder: 'worktrees' },
];

for (const { title, folder } of redirections) {
  test(title, async () => {
    const directory = await mkdtemp(join(root, 'case-'));
    const cacheRoot = join(directory, 'cache');
    const elsewhere = join(directory, 'elsewhere');
    await mkdir(cacheRoot);
    await mkdir(elsewhere);
    await symlink(elsewhere, join(cacheRoot, folder), 'junction');
    await assertRefusedWithoutWrites(cacheRoot, `Redirected mission cache directory: ${join(cacheRoot, folder)}`);
  });
}

test('prepareMission writes the manifest and worktree below an unmarked cache root', async () => {
  const cacheRoot = join(await mkdtemp(join(root, 'case-')), 'cache');
  const run = await prepare(cacheRoot);
  assert.deepEqual(await readdir(join(cacheRoot, 'runs')), [`${run.runId}.json`]);
  assert.deepEqual(await readdir(join(cacheRoot, 'worktrees', 'mission', run.runId)), ['job-1']);
});
