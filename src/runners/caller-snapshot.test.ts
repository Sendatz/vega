import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import { callerSnapshot } from './caller-snapshot.js';

describe('caller snapshot', () => {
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

async function fixture(t: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(await realpath(cacheRoot), 'caller snapshot '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(join(repo, 'nested'), { recursive: true });
  const git = (...args: string[]) => execGit(repo, [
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

test('distinguishes same-length dirty edits with identical Git records and leaves the index alone', async (t) => {
  const { repo, write, status, snapshot } = await fixture(t);
  await utimes(join(repo, 'nested/file'), new Date(0), new Date(0));
  await write('tracked', 'first');
  const index = await readFile(join(repo, '.git/index'));
  const records = await status();
  const before = await snapshot();
  assert.equal(before.clean, false);
  assert.match(before.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(await snapshot(), before);
  await write('tracked', 'other');
  assert.equal(await status(), records);
  assert.notEqual((await snapshot()).fingerprint, before.fingerprint);
  await write('tracked', 'first');
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await readFile(join(repo, '.git/index')), index);
});

test('distinguishes a new staged blob with identical MM status and worktree contents', async (t) => {
  const { git, status, write, snapshot } = await fixture(t);
  await write('tracked', 'stage one');
  await git('add', 'tracked');
  const first = (await git('rev-parse', ':tracked')).trim();
  await write('tracked', 'stage two');
  await git('add', 'tracked');
  await write('tracked', 'unstaged');
  assert.match(await status(), /1 MM /);
  const before = await snapshot();
  await git('update-index', '--cacheinfo', '100644', first, 'tracked');
  assert.match(await status(), /1 MM /);
  assert.notEqual((await snapshot()).fingerprint, before.fingerprint);
});

test('clean snapshots include the branch and commit but ignore tracking metadata', async (t) => {
  const { git, snapshot } = await fixture(t);
  const main = await snapshot();
  assert.equal(main.clean, true);
  await git('switch', '-qc', 'topic');
  const topic = await snapshot();
  assert.equal(topic.clean, true);
  assert.notEqual(topic.fingerprint, main.fingerprint);
  await git('branch', '--set-upstream-to=main');
  assert.deepEqual(await snapshot(), topic);
  await git('commit', '--allow-empty', '-qm', 'new head');
  const next = await snapshot();
  assert.equal(next.clean, true);
  assert.notEqual(next.fingerprint, topic.fingerprint);
});

const unusual = 'nested/  first\tsecond\nthird\\last  ';

test('hashes untracked bytes and executable bits under the exact Git name', async (t) => {
  const { repo, git, write, snapshot } = await fixture(t);
  await git('config', 'status.showUntrackedFiles', 'no');
  await write(unusual, 'one');
  await chmod(join(repo, unusual), 0o644);
  const first = await snapshot();
  assert.equal(first.clean, false);
  await write(unusual, 'two');
  const second = await snapshot();
  assert.notEqual(second.fingerprint, first.fingerprint);
  await chmod(join(repo, unusual), 0o654);
  assert.notEqual((await snapshot()).fingerprint, second.fingerprint);
});

test('hashes the raw symlink text and never follows its target', async (t) => {
  const { repo, root, snapshot } = await fixture(t);
  const link = join(repo, 'link');
  const target = join(root, 'outside');
  await symlink(target, link);
  const dangling = await snapshot();
  assert.equal(dangling.clean, false);
  await writeFile(target, 'new contents');
  assert.deepEqual(await snapshot(), dangling);
  const mode = (await lstat(link)).mode & 0o777;
  await rm(link);
  await writeFile(link, target);
  await chmod(link, mode);
  assert.notEqual((await snapshot()).fingerprint, dangling.fingerprint);
  await rm(link);
  await symlink(Buffer.from([0xfe]), link);
  const first = await snapshot();
  await rm(link);
  await symlink(Buffer.from([0xff]), link);
  assert.notEqual((await snapshot()).fingerprint, first.fingerprint);
});

test('includes missing parents, staged deletions and the destination of a rename', async (t) => {
  const { repo, git, write, snapshot } = await fixture(t);
  await rm(join(repo, 'nested'), { recursive: true });
  const removed = await snapshot();
  assert.equal(removed.clean, false);
  assert.deepEqual(await snapshot(), removed);
  await git('add', '-u');
  assert.notEqual((await snapshot()).fingerprint, removed.fingerprint);
  await mkdir(join(repo, 'nested'));
  await git('mv', 'tracked', unusual);
  await write(unusual, 'one');
  const renamed = await snapshot();
  await write(unusual, 'two');
  assert.notEqual((await snapshot()).fingerprint, renamed.fingerprint);
});

test('refuses to descend through a symlink or a file at a deleted directory', async (t) => {
  const { root, repo, write, snapshot } = await fixture(t);
  const parent = join(repo, 'nested');
  await rm(parent, { recursive: true });
  await symlink(root, parent, 'dir');
  await assert.rejects(snapshot(), /parent/);
  await rm(parent);
  await write('nested', 'replacement');
  await assert.rejects(snapshot(), /parent/);
});

test('refuses a directory or a socket in place of a tracked file', async (t) => {
  const { repo, snapshot } = await fixture(t);
  const file = join(repo, 'tracked');
  await rm(file);
  await mkdir(file);
  await assert.rejects(snapshot(), /Unsupported/);
  await rm(file, { recursive: true });
  const cwd = process.cwd();
  const server = createServer();
  try {
    process.chdir(repo);
    await new Promise<void>((ready, failed) => server.once('error', failed).listen('tracked', ready));
    await assert.rejects(snapshot(), /Unsupported/);
  } finally {
    await new Promise<void>((closed) => server.close(() => closed()));
    process.chdir(cwd);
  }
});

test('rejects a missing submodule and unavailable Git state', async (t) => {
  const { root, git, snapshot } = await fixture(t);
  const head = (await git('rev-parse', 'HEAD')).trim();
  await git('update-index', '--add', '--cacheinfo', '160000', head, 'module');
  await assert.rejects(snapshot(), /submodule/);
  await assert.rejects(callerSnapshot(join(root, 'missing')));
  await writeFile(join(root, '.git'), 'gitdir: unavailable\n');
  await assert.rejects(callerSnapshot(root));
});
});
