import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execFixtureGit, isFixtureSetupCommand } from '../core/git-setup.test.fixture.js';
import { execGit } from '../core/git.js';
import { callerSnapshot } from './caller-snapshot.js';

export const unusual = 'nested/  first\tsecond\nthird\\last  ';

export function installCallerSnapshotGitEnv(): void {
  const savedGitEnv = new Map<string, string | undefined>();
  before(() => {
    savedGitEnv.clear();
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('GIT_')) {
        savedGitEnv.set(name, process.env[name]);
        delete process.env[name];
      }
    }
    const overrides = {
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: '/dev/null',
      GIT_CONFIG_KEY_1: 'core.attributesFile', GIT_CONFIG_VALUE_1: '/dev/null',
    };
    for (const [k, v] of Object.entries(overrides)) {
      if (!savedGitEnv.has(k)) savedGitEnv.set(k, process.env[k]);
      process.env[k] = v;
    }
  });
  after(() => {
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('GIT_') && !savedGitEnv.has(name)) delete process.env[name];
    }
    for (const [k, v] of savedGitEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

export async function fixture(t: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(await realpath(cacheRoot), 'caller snapshot '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(join(repo, 'nested'), { recursive: true });
  const git = async (...args: string[]) => (isFixtureSetupCommand(args) ? execFixtureGit : execGit)(repo, [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ]);
  const status = () => git(
    '--no-optional-locks', 'status', '--porcelain=v2', '-z', '--branch', '--no-renames', '--untracked-files=all',
  );
  const write = (name: string, value: string) => writeFile(join(repo, name), value);
  await git('init', '-q', '--template=', '-b', 'main');
  await write('tracked', 'original');
  await write('nested/file', 'nested');
  await git('add', '-A');
  await git('commit', '-qm', 'initial');
  return { root, repo, git, status, write, snapshot: () => callerSnapshot(repo) };
}
