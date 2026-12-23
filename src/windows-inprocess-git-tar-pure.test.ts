import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { execGit, tryAddLinkedWorktreeInProcess, tryExecGitSyncInProcess } from './core/git.js';
import { parsePackSource, tryUnpackSimpleTarGzInProcess } from './core/pack-sources.js';
import { withAmbientEnv } from './core/signing-env.js';
import { tryMaterializeSmallCandidate } from './runners/candidate.js';

const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
const commit = '-c user.name=T -c user.email=t@localhost commit';

function windowsFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-win-inprocess-')));
  const { platform } = process;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  initCommittedGitRepo(root, { 'src/lib/a.txt': 'a\n' });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  return { root, git: (args: string, gitEnv: NodeJS.ProcessEnv = env) => tryExecGitSyncInProcess(root, args.split(' '), gitEnv)?.trim() };
}

test('file URLs keep POSIX pack paths and reject invalid escapes on Windows', (t) => {
  windowsFixture(t);
  assert.deepEqual(parsePackSource('file:///tmp/x'), { kind: 'file', path: '/tmp/x' });
  for (const raw of ['file:///tmp%2Fx', 'file:///%zz', 'file://%zz/x']) assert.throws(() => parsePackSource(raw));
});

test('in-process init disables core.filemode on Windows', async (t) => {
  const { root, git } = windowsFixture(t);
  assert.equal(git('init -qb main sync'), '');
  await withAmbientEnv(env, () => execGit(root, ['init', '-qb', 'main', 'async']));
  for (const repo of ['sync', 'async']) assert.match(readFileSync(join(root, repo, '.git/config'), 'utf8'), /^\tfilemode = false$/m);
});

test('add, checkout, restore and commit -a leave files governed by attributes to git on Windows', (t) => {
  const { root, git } = windowsFixture(t);
  const commands = [...['add', 'checkout', 'restore'].map((name) => `${name} -- src/lib/a.txt`), `${commit} -qam edit`];
  mkdirSync(join(root, '.git/info'), { recursive: true });
  for (const content of ['b\r\n', 'c\n']) {
    for (const attributes of ['.gitattributes', 'src/.gitattributes', '.git/info/attributes']) {
      writeFileSync(join(root, 'src/lib/a.txt'), content);
      writeFileSync(join(root, attributes), '*.txt ident\n');
      for (const command of commands) assert.equal(git(command), undefined, `${attributes} ${command}`);
      rmSync(join(root, attributes));
    }
    for (const command of commands.toReversed()) assert.equal(git(command), '', command);
  }
});

test('trees with 8.3 short names or symlinks are not checked out in-process on Windows', (t) => {
  const { git } = windowsFixture(t);
  for (const [path, mode] of [['PROGRA~1', '100644'], ['link', '120000']]) {
    for (const command of [`update-index --add --cacheinfo ${mode} ${git('rev-parse HEAD:src/lib/a.txt')} ${path}`, `${commit} -qm unsafe`, `branch unsafe-${mode}`, ...['update-ref refs/heads/main', 'read-tree'].map((name) => `${name} ${git('rev-parse HEAD')}`)]) assert.equal(git(command), '', command);
    for (const command of ['switch', 'checkout', 'merge -q --no-edit', 'merge -q --ff-only', 'merge -q --no-ff -m m', 'rebase']) assert.equal(git(`${command} unsafe-${mode}`), undefined, `${path} ${command}`);
  }
});

test('worktree add and candidates leave nothing behind for git to trip over on Windows', async (t) => {
  const { root, git } = windowsFixture(t);
  const rejects = async (target = 'w'.repeat(255), gitEnv: NodeJS.ProcessEnv = env) => {
    assert.equal(git(`worktree add -b wt ${target}`, gitEnv), undefined);
    assert.equal(await withAmbientEnv(gitEnv, () => tryAddLinkedWorktreeInProcess(root, join(root, target), 'wt', git('rev-parse HEAD') ?? '')), false);
    for (const path of [target, '.git/worktrees/wt', '.git/refs/heads/wt']) assert.ok(!existsSync(join(root, path)), path);
  };
  writeFileSync(join(root, '.git/global'), '[core]\n\tautocrlf = true\n');
  await rejects('wt', { ...env, GIT_CONFIG_GLOBAL: join(root, '.git/global') });
  assert.equal(git(`worktree add -b other sub/${'w'.repeat(255)}`), '');
  await rejects();
  git(`update-index --add --cacheinfo 120000 ${git('rev-parse HEAD:src/lib/a.txt')} link`);
  git(`${commit} -qm link`);
  await rejects('wt');
  mkdirSync(join(root, 'stage'));
  assert.equal(tryMaterializeSmallCandidate(join(root, 'stage'), 'sha1', git('rev-parse HEAD^{tree}') ?? '', [join(root, '.git/objects')], false), false);
  assert.deepEqual(readdirSync(join(root, 'stage')), []);
});

test('archives with unsafe Windows names are not unpacked in-process', async (t) => {
  const { root } = windowsFixture(t);
  const unpack = (name: string, tarEnv: NodeJS.ProcessEnv = { Path: '/usr/bin:/bin' }) => {
    const archive = Buffer.alloc(1536);
    for (const [offset, field] of [[0, name], [100, '0000644'], [124, '00000000000'], [148, '        ']] as const) archive.write(field, offset);
    archive.write(`${archive.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
    writeFileSync(join(root, 'pack.tgz'), gzipSync(archive));
    return withAmbientEnv(tarEnv, () => tryUnpackSimpleTarGzInProcess(join(root, 'pack.tgz'), mkdtempSync(join(root, 'stage-'))));
  };
  assert.ok(await unpack('./rules/console.txt'));
  assert.equal(await unpack('rules/console.txt', { Path: '/untrusted' }), undefined);
  for (const name of ['a:b', 'PROGRA~1/x', 'dir./x', 'x ', 'nul', 'rules/COM1.txt']) assert.equal(await unpack(name), undefined, name);
});

test('merge, mv, rebase, cherry-pick, rm and hash-object leave unsafe worktrees to git on Windows', (t) => {
  const { root, git } = windowsFixture(t);
  for (const command of [`update-index --add --cacheinfo 100644 ${git('rev-parse HEAD:src/lib/a.txt')} side`, `${commit} -qm side`, 'branch side', 'reset -q --hard HEAD~1']) assert.equal(git(command), '', command);
  const commands = ['merge -q --no-ff -m m side', 'mv src/lib/a.txt c.txt', 'rm -q src/lib/a.txt', 'merge -q --no-edit side', 'cherry-pick side', 'rebase side', 'hash-object -w src/lib/a.txt'];
  for (const [path, content] of [['.git/global', '[core]\n\tautocrlf = true\n'], ['src/.gitattributes', '*.txt ident\n'], ['src/lib/a.txt', 'edit\n']] as const) {
    writeFileSync(join(root, path), content);
    for (const command of commands) assert.equal(git(command, path === '.git/global' ? { ...env, GIT_CONFIG_GLOBAL: join(root, path) } : env), undefined, `${path} ${command}`);
    assert.deepEqual([readFileSync(join(root, path), 'utf8'), ...readdirSync(root)], [content, '.git', 'src']);
    rmSync(join(root, 'src/.gitattributes'), { force: true });
  }
  for (const command of ['checkout -- src/lib/a.txt', ...commands.slice(0, 2), 'rm -q c.txt']) assert.equal(git(command), '', command);
});
