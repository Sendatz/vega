import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';

import { resolveCacheRoot } from './cache.js';
import { resolveGitCommonDirectory } from './git-common-dir.js';
import { tryExecGitSyncInProcess, tryQueryGitCommonDirSync } from './git.js';

const execFileAsync = promisify(execFile);
const skip = process.platform === 'win32';
const query = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

function runner(overrides: NodeJS.ProcessEnv = {}) {
  return async (cwd: string, args: readonly string[]): Promise<string> => {
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
      ...overrides,
    };
    const queried = tryQueryGitCommonDirSync(cwd, args, env);
    if (queried !== undefined) {
      if (queried.ok) return queried.stdout;
      throw new Error('fatal: not a git repository');
    }
    const fast = tryExecGitSyncInProcess(cwd, args, env);
    if (fast !== undefined) return fast;
    const { stdout } = await execFileAsync('git', args, { cwd, env });
    return stdout;
  };
}

const git = runner();

async function makeRoot(t: TestContext): Promise<string> {
  const parent = join(resolveCacheRoot(), 'test-tmp');
  await mkdir(parent, { recursive: true });
  const root = await realpath(await mkdtemp(join(parent, 'git-common-dir-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function initRepository(repo: string): Promise<void> {
  await mkdir(repo, { recursive: true });
  await git(repo, ['init', '-q', '-b', 'main']);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base', '--allow-empty']);
}

async function makeNestedChild(t: TestContext, head: string, directories = ['refs', 'objects']) {
  const repo = join(await makeRoot(t), 'repo');
  await initRepository(repo);
  const child = join(repo, 'sub');
  const metadata = join(child, '.git');
  for (const name of directories) await mkdir(join(metadata, name), { recursive: true });
  await writeFile(join(metadata, 'HEAD'), head);
  return { child, metadata, parent: join(repo, '.git'), objects: join(repo, '.git', 'objects') };
}

async function resolveWith(result: () => Promise<string>) {
  const calls: { cwd: string; args: readonly string[] }[] = [];
  const directory = await resolveGitCommonDirectory('/work tree', (cwd, args) => {
    calls.push({ cwd, args: [...args] });
    return result();
  });
  return { directory, calls };
}

const once = [{ cwd: '/work tree', args: query }];

for (const [name, output, expected] of [
  ['an absolute path', '/repo/.git\n', '/repo/.git'],
  ['embedded line breaks', '/a\nwarning: b\r\nc/.git\n', '/a\nwarning: b\r\nc/.git'],
  ['a trailing line feed', '/repo\n\n', '/repo\n'],
  ['a trailing carriage return', '/repo\r\n', '/repo\r'],
  ['trailing blanks', '/repo \t\n', '/repo \t'],
  ['empty output', '', undefined],
  ['an empty path', '\n', undefined],
  ['a relative path', '.git\n', undefined],
  ['a NUL byte', '/repo\0/.git\n', undefined],
  ['a missing final line feed', '/repo/.git', undefined],
] as const) {
  test(`queries Git once and reads ${name}`, async () => {
    assert.deepEqual(await resolveWith(async () => output), { directory: expected, calls: once });
  });
}

test('returns undefined without retrying a failed command', async () => {
  const rejected = await resolveWith(() => Promise.reject(new Error('git failed')));
  assert.deepEqual(rejected, { directory: undefined, calls: once });
  const thrown = await resolveWith(() => { throw new Error('spawn failed'); });
  assert.deepEqual(thrown, { directory: undefined, calls: once });
});

test('returns undefined outside a repository', async (t) => {
  const root = await makeRoot(t);
  assert.equal(await resolveGitCommonDirectory(root, runner({ GIT_CEILING_DIRECTORIES: join(root, '..') })), undefined);
});

test('resolves the parent when a nested HEAD is not a valid reference', { skip }, async (t) => {
  const { child, parent } = await makeNestedChild(t, 'refs/heads/main\n');
  assert.equal(await resolveGitCommonDirectory(child, git), parent);
});

test('resolves a nested child with a valid HEAD reference', async (t) => {
  const { child, metadata } = await makeNestedChild(t, 'ref: refs/heads/main\n');
  assert.equal(await resolveGitCommonDirectory(child, git), metadata);
});

test('resolves the parent when a nested commondir target is missing', { skip }, async (t) => {
  const { child, metadata, parent } = await makeNestedChild(t, 'ref: refs/heads/main\n');
  await writeFile(join(metadata, 'commondir'), 'missing\n');
  assert.equal(await resolveGitCommonDirectory(child, git), parent);
});

test('follows a per-call object directory when a nested child has no objects', { skip }, async (t) => {
  const { child, metadata, parent, objects } = await makeNestedChild(t, 'ref: refs/heads/main\n', ['refs']);
  assert.equal(await resolveGitCommonDirectory(child, runner({ GIT_OBJECT_DIRECTORY: objects })), metadata);
  assert.equal(await resolveGitCommonDirectory(child, git), parent);
});

test('resolves the shared directory of a linked worktree', async (t) => {
  const root = await makeRoot(t);
  const repo = join(root, 'repo');
  const peer = join(root, 'peer');
  await initRepository(repo);
  await git(repo, ['worktree', 'add', '-q', '--detach', peer]);
  const privateDirectory = await git(peer, ['rev-parse', '--absolute-git-dir']);
  assert.equal(privateDirectory, `${join(repo, '.git', 'worktrees', 'peer')}\n`);
  assert.equal(await resolveGitCommonDirectory(peer, git), join(repo, '.git'));
});

for (const [name, directory] of [
  ['embedded line breaks', 'a b\twarning:\nfatal: c\r\nd'],
  ['blanks at both ends', ' repo \t'],
] as const) {
  test(`resolves a repository root with ${name}`, { skip }, async (t) => {
    const repo = join(await makeRoot(t), directory);
    await initRepository(repo);
    assert.equal(await resolveGitCommonDirectory(repo, git), join(repo, '.git'));
  });
}

for (const [name, ending] of [['a space', ' '], ['a line feed', '\n'], ['a carriage return', '\r']] as const) {
  test(`keeps a common directory ending in ${name}`, { skip }, async (t) => {
    const root = await makeRoot(t);
    const directory = join(root, `bare${ending}`);
    await git(root, ['init', '-q', '--bare', directory]);
    assert.equal(await resolveGitCommonDirectory(directory, git), directory);
  });
}
