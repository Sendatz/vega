import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { runDoctor } from './doctor.js';
import { gitPrimaryRepoRoot, tryCommitAllLooseSync, tryExecGitSyncInProcess } from './git.js';
import { withAmbientEnv } from './signing-env.js';
import {
  approveRepoTrust,
  computeConfigHash,
  defaultTrustStorePath,
  evaluateRepoTrust,
  revokeRepoTrust,
  saveTrustStore,
} from './trust.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const resolvePrimary = (p: string) => withAmbientEnv(isolatedGitEnv, () => gitPrimaryRepoRoot(p));

async function withScratch(run: (directory: string) => Promise<void>): Promise<void> {
  const root = process.env.SVEGA_CACHE_DIR || tmpdir();
  await mkdir(root, { recursive: true });
  const directory = await realpath(await mkdtemp(join(root, 'svega-config-wt-')));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('repository trust inherits from linked git worktree primary checkout only on matching hash', async () => {
  await withScratch(async (directory) => {
    const mainRepo = join(directory, 'main');
    const linkedWorktree = join(directory, 'linked-wt');
    const worktreeAlias = join(directory, 'linked-wt-alias');
    const unrelatedRepo = join(directory, 'unrelated');
    const bareRepo = join(directory, 'bare.git');
    const bareWorktree = join(directory, 'bare-wt');
    const nonGitDir = join(directory, 'plain');
    const homeDir = join(directory, 'home');
    const configText = JSON.stringify({ tests: { unit: { command: 'npm test' } } }, null, 2) + '\n';
    const modifiedConfigText = JSON.stringify({ tests: { unit: { command: 'node --test' } } }, null, 2) + '\n';

    await Promise.all([
      mkdir(mainRepo, { recursive: true }),
      mkdir(unrelatedRepo, { recursive: true }),
      mkdir(nonGitDir, { recursive: true }),
      mkdir(homeDir, { recursive: true }),
    ]);

    const gitEnv: NodeJS.ProcessEnv = {
      ...isolatedGitEnv,
      HOME: homeDir,
      XDG_CONFIG_HOME: join(homeDir, '.config'),
      SVEGA_CACHE_DIR: join(directory, 'doctor-cache'),
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.test',
    };
    const initRepo = async (repoPath: string): Promise<string> => {
      assert.notEqual(tryExecGitSyncInProcess(repoPath, ['init', '-b', 'main'], gitEnv), undefined);
      await writeFile(join(repoPath, '.svega.json'), configText);
      const sha = withAmbientEnv(gitEnv, () =>
        tryCommitAllLooseSync(repoPath, {
          message: 'init',
          authorName: 'Test',
          authorEmail: 'test@example.test',
        }));
      assert.ok(sha !== undefined);
      return sha;
    };

    const initSha = await initRepo(mainRepo);
    assert.notEqual(tryExecGitSyncInProcess(mainRepo, ['worktree', 'add', '-b', 'feature', linkedWorktree], gitEnv), undefined);
    await symlink(linkedWorktree, worktreeAlias, 'junction');
    await initRepo(unrelatedRepo);

    assert.notEqual(tryExecGitSyncInProcess(directory, ['init', '--bare', '-b', 'main', bareRepo], gitEnv), undefined);
    await cp(join(mainRepo, '.git', 'objects'), join(bareRepo, 'objects'), { recursive: true });
    await writeFile(join(bareRepo, 'refs', 'heads', 'main'), `${initSha}\n`);
    await writeFile(join(bareRepo, 'refs', 'heads', 'bare-branch'), `${initSha}\n`);
    const bareWtAdmin = join(bareRepo, 'worktrees', 'bare-wt');
    await mkdir(bareWtAdmin, { recursive: true });
    await mkdir(bareWorktree, { recursive: true });
    await writeFile(join(bareWtAdmin, 'gitdir'), `${join(bareWorktree, '.git')}\n`);
    await writeFile(join(bareWtAdmin, 'commondir'), '../..\n');
    await writeFile(join(bareWtAdmin, 'HEAD'), 'ref: refs/heads/bare-branch\n');
    await writeFile(join(bareWorktree, '.git'), `gitdir: ${bareWtAdmin}\n`);

    const canonicalMain = await realpath(mainRepo);
    const canonicalWorktree = await realpath(linkedWorktree);
    const canonicalUnrelated = await realpath(unrelatedRepo);

    assert.equal(await resolvePrimary(canonicalMain), undefined);
    assert.equal(await resolvePrimary(canonicalWorktree), canonicalMain);
    assert.equal(await resolvePrimary(worktreeAlias), canonicalMain);
    assert.equal(await resolvePrimary(nonGitDir), undefined);
    assert.equal(await resolvePrimary(bareRepo), undefined);
    assert.equal(await resolvePrimary(bareWorktree), undefined);

    const trustPath = defaultTrustStorePath(homeDir, {});
    const approvedHash = computeConfigHash(configText);
    let store = approveRepoTrust({ version: 1, repos: {}, trustedSources: [] }, canonicalMain, approvedHash);
    await saveTrustStore(store, trustPath);

    const primaryForWorktree = await resolvePrimary(canonicalWorktree);
    assert.equal(primaryForWorktree, canonicalMain);

    assert.deepEqual(evaluateRepoTrust({
      repoRoot: canonicalWorktree,
      configHash: computeConfigHash(await readFile(join(canonicalWorktree, '.svega.json'), 'utf8')),
      hasExecutableConfig: true,
      store,
      fallbackRepoRoots: [primaryForWorktree],
    }), { status: 'trusted', currentHash: approvedHash, approvedHash });

    const doctorTrusted = await withAmbientEnv(gitEnv, () => runDoctor({ cwd: canonicalWorktree, homeDir, env: gitEnv }));
    assert.equal(doctorTrusted.checks.find((entry) => entry.id === 'trust')?.message, 'trusted');

    await writeFile(join(canonicalWorktree, '.svega.json'), modifiedConfigText);
    const modifiedHash = computeConfigHash(modifiedConfigText);
    assert.deepEqual(evaluateRepoTrust({
      repoRoot: canonicalWorktree,
      configHash: modifiedHash,
      hasExecutableConfig: true,
      store,
      fallbackRepoRoots: [primaryForWorktree],
    }), { status: 'changed', currentHash: modifiedHash, approvedHash });

    const doctorChanged = await withAmbientEnv(gitEnv, () => runDoctor({ cwd: canonicalWorktree, homeDir, env: gitEnv }));
    const changedCheck = doctorChanged.checks.find((entry) => entry.id === 'trust');
    assert.equal(changedCheck?.message, 'changed');
    assert.equal(changedCheck?.status, 'warn');

    const primaryForUnrelated = await resolvePrimary(canonicalUnrelated);
    assert.equal(primaryForUnrelated, undefined);
    assert.deepEqual(evaluateRepoTrust({
      repoRoot: canonicalUnrelated,
      configHash: approvedHash,
      hasExecutableConfig: true,
      store,
      fallbackRepoRoots: [],
    }), { status: 'untrusted', currentHash: approvedHash });

    const doctorUnrelated = await withAmbientEnv(gitEnv, () => runDoctor({ cwd: canonicalUnrelated, homeDir, env: gitEnv }));
    const unrelatedCheck = doctorUnrelated.checks.find((entry) => entry.id === 'trust');
    assert.equal(unrelatedCheck?.message, 'untrusted');
    assert.equal(unrelatedCheck?.status, 'warn');

    await writeFile(join(canonicalWorktree, '.svega.json'), configText);
    store = revokeRepoTrust(store, canonicalMain);
    await saveTrustStore(store, trustPath);
    assert.deepEqual(evaluateRepoTrust({
      repoRoot: canonicalWorktree,
      configHash: approvedHash,
      hasExecutableConfig: true,
      store,
      fallbackRepoRoots: [primaryForWorktree],
    }), { status: 'untrusted', currentHash: approvedHash });

    const doctorRevoked = await withAmbientEnv(gitEnv, () => runDoctor({ cwd: canonicalWorktree, homeDir, env: gitEnv }));
    const revokedCheck = doctorRevoked.checks.find((entry) => entry.id === 'trust');
    assert.equal(revokedCheck?.message, 'untrusted');
    assert.equal(revokedCheck?.status, 'warn');
  });
});
