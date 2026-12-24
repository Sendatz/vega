import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildEvolveReport } from './evolve.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from './git.js';
import { mergePolicyPacks } from './policy-pack.js';
import { withAmbientEnv } from './signing-env.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

async function emptyRepo(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'svega-evolve-index-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktreeRoot = join(root, 'repo');
  await mkdir(worktreeRoot);
  assert.notEqual(tryExecGitSyncInProcess(worktreeRoot, ['init', '-q', '-b', 'main'], isolatedGitEnv), undefined);
  return { worktreeRoot, cachePaths: { worktreeDir: join(root, 'cache') }, policy: mergePolicyPacks([]) };
}

test('rejects the report when the tracked files of a corrupt index cannot be listed', async (t) => {
  const options = await emptyRepo(t);
  const sha = withAmbientEnv(isolatedGitEnv, () => tryCommitAllLooseSync(options.worktreeRoot, {
    message: 'Initial commit', allowEmpty: true, authorName: 'Fixture', authorEmail: 'fixture@example.test',
  }));
  assert.ok(sha !== undefined);
  await writeFile(join(options.worktreeRoot, '.git', 'index'), 'invalid');
  const failure = Object.assign(new Error('fatal: .git/index: index file smaller than expected'), { code: 128 });
  const listed: (readonly string[])[] = [];
  const runner = (_cwd: string, args: readonly string[]) => {
    listed.push(args);
    return Promise.reject(failure);
  };

  await assert.rejects(withAmbientEnv(isolatedGitEnv, () => buildEvolveReport({ ...options, git: { runner } })), failure);
  assert.deepEqual(listed, [['ls-files', '-z']]);
});

test('reports empty replay coverage for a repository without commits', async (t) => {
  const options = await emptyRepo(t);

  const report = await withAmbientEnv(isolatedGitEnv, () => buildEvolveReport(options));

  assert.equal(report.scannedCommits, 0);
  assert.deepEqual(report.causes, []);
});
