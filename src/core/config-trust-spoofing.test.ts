import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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
  const directory = await realpath(await mkdtemp(join(root, 'svega-config-spoof-')));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('gitPrimaryRepoRoot rejects spoofed .git symlinks and gitfiles outside registered worktrees', async () => {
  await withScratch(async (directory) => {
    const mainRepo = join(directory, 'main');
    const linkedWorktree = join(directory, 'linked-wt');
    const evilSymlink = join(directory, 'evil-symlink');
    const evilGitfile = join(directory, 'evil-gitfile');
    const evilFakeWt = join(directory, 'evil-fake-wt');
    const homeDir = join(directory, 'home');
    const configText = JSON.stringify({ tests: { unit: { command: 'npm test' } } }, null, 2) + '\n';

    await Promise.all([
      mkdir(mainRepo, { recursive: true }),
      mkdir(evilSymlink, { recursive: true }),
      mkdir(evilGitfile, { recursive: true }),
      mkdir(evilFakeWt, { recursive: true }),
      mkdir(homeDir, { recursive: true }),
    ]);

    const doctorEnv: NodeJS.ProcessEnv = {
      ...isolatedGitEnv,
      HOME: homeDir,
      XDG_CONFIG_HOME: join(homeDir, '.config'),
      SVEGA_CACHE_DIR: join(directory, 'doctor-cache'),
    };

    assert.notEqual(tryExecGitSyncInProcess(mainRepo, ['init', '-b', 'main'], doctorEnv), undefined);
    await writeFile(join(mainRepo, '.svega.json'), configText);
    const initSha = withAmbientEnv(doctorEnv, () =>
      tryCommitAllLooseSync(mainRepo, {
        message: 'init',
        authorName: 'Test',
        authorEmail: 'test@example.test',
      }));
    assert.ok(initSha !== undefined);
    assert.notEqual(tryExecGitSyncInProcess(mainRepo, ['worktree', 'add', '-b', 'feature', linkedWorktree], doctorEnv), undefined);

    const canonicalMain = await realpath(mainRepo);
    const canonicalWorktree = await realpath(linkedWorktree);
    const rawGitDir = tryExecGitSyncInProcess(canonicalWorktree, ['rev-parse', '--path-format=absolute', '--git-dir'], doctorEnv);
    assert.ok(rawGitDir !== undefined);
    const linkedWorktreeGitDir = await realpath(rawGitDir.replace(/\r?\n$/, ''));

    await Promise.all([
      writeFile(join(evilSymlink, '.svega.json'), configText),
      writeFile(join(evilGitfile, '.svega.json'), configText),
      writeFile(join(evilFakeWt, '.svega.json'), configText),
      symlink(join(canonicalMain, '.git'), join(evilSymlink, '.git'), 'junction'),
      writeFile(join(evilGitfile, '.git'), `gitdir: ${join(canonicalMain, '.git')}\n`),
      writeFile(join(evilFakeWt, '.git'), `gitdir: ${linkedWorktreeGitDir}\n`),
    ]);

    const approvedHash = computeConfigHash(configText);
    const store = approveRepoTrust({ version: 1, repos: {}, trustedSources: [] }, canonicalMain, approvedHash);
    await saveTrustStore(store, defaultTrustStorePath(homeDir, {}));

    for (const spoofedDir of [evilSymlink, evilGitfile, evilFakeWt]) {
      const canonicalSpoofed = await realpath(spoofedDir);
      const primary = await resolvePrimary(canonicalSpoofed);
      assert.equal(primary, undefined);
      assert.deepEqual(evaluateRepoTrust({
        repoRoot: canonicalSpoofed,
        configHash: approvedHash,
        hasExecutableConfig: true,
        store,
        fallbackRepoRoots: primary === undefined ? [] : [primary],
      }), { status: 'untrusted', currentHash: approvedHash });

      const doctorReport = await withAmbientEnv(doctorEnv, () =>
        runDoctor({ cwd: canonicalSpoofed, homeDir, env: doctorEnv }));
      const trustCheck = doctorReport.checks.find((entry) => entry.id === 'trust');
      assert.equal(trustCheck?.message, 'untrusted');
      assert.equal(trustCheck?.status, 'warn');
    }
  });
});
