import assert from 'node:assert/strict';

import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { after, before, test } from 'node:test';

import { execFixtureGit } from '../core/git-setup.test.fixture.js';
import { execGit } from '../core/git.js';

import { fixture } from './adapters.test.fixture.js';

import { createIsolatedWorktree } from './orchestrators.js';

const savedAdaptersGitEnv: Record<string, string | undefined> = {};

before(() => {

  for (const key of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_ATTR_NOSYSTEM']) {

    savedAdaptersGitEnv[key] = process.env[key];

  }

  process.env.GIT_CONFIG_NOSYSTEM = '1';

  process.env.GIT_CONFIG_GLOBAL = '/dev/null';

  process.env.GIT_ATTR_NOSYSTEM = '1';

});

after(() => {

  for (const [k, v] of Object.entries(savedAdaptersGitEnv)) {

    if (v === undefined) delete process.env[k];

    else process.env[k] = v;

  }

});

test('rejects worktree cache paths inside linked worktrees or symlinked locks without writing', async (t) => {
  const root = await fixture(t);
  const repoRoot = join(root, 'repo');
  const linked = join(root, 'linked-wt');
  const escapedCache = join(root, 'escaped-cache');
  await mkdir(repoRoot);
  execFixtureGit(repoRoot, ['init', '-b', 'main']);
  await writeFile(join(repoRoot, 'example.txt'), 'base');
  await execGit(repoRoot, ['add', '.']);
  await execGit(repoRoot, ['-c', 'user.name=Svega', '-c', 'user.email=svega@example.test', 'commit', '-m', 'Base']);
  await execGit(repoRoot, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-b', 'feat/linked', linked]);

  await assert.rejects(
    createIsolatedWorktree({ repoRoot, cacheRoot: join(linked, '.bad-cache'), jobId: 'linked-escape' }),
    /outside/i,
  );
  await assert.rejects(realpath(join(linked, '.bad-cache')), { code: 'ENOENT' });

  await mkdir(escapedCache);
  await symlink(join(repoRoot, 'escaped-locks'), join(escapedCache, 'locks'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    createIsolatedWorktree({ repoRoot, cacheRoot: escapedCache, jobId: 'symlink-locks' }),
    /outside/i,
  );
  await assert.rejects(realpath(join(repoRoot, 'escaped-locks')), { code: 'ENOENT' });
});
