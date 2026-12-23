import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { execGit, tryExecGitSyncInProcess } from './core/git.js';
import { parsePackSource, tryUnpackSimpleTarGzInProcess } from './core/pack-sources.js';
import { withAmbientEnv } from './core/signing-env.js';

const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };

function windowsFixture(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-win-inprocess-')));
  const { platform } = process;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  initCommittedGitRepo(root, { 'src/lib/a.txt': 'a\n' });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  return root;
}

test('file URLs keep POSIX pack paths and reject invalid escapes on Windows', (t) => {
  windowsFixture(t);
  assert.deepEqual(parsePackSource('file:///tmp/x'), { kind: 'file', path: '/tmp/x' });
  for (const raw of ['file:///tmp%2Fx', 'file:///%zz', 'file://%zz/x']) assert.throws(() => parsePackSource(raw));
});

test('in-process init disables core.filemode on Windows', async (t) => {
  const root = windowsFixture(t);
  assert.equal(tryExecGitSyncInProcess(root, ['init', '-qb', 'main', 'sync'], env), '');
  await withAmbientEnv(env, () => execGit(root, ['init', '-qb', 'main', 'async']));
  for (const repo of ['sync', 'async']) assert.match(readFileSync(join(root, repo, '.git/config'), 'utf8'), /^\tfilemode = false$/m);
});

test('commit -a leaves CRLF files governed by .gitattributes to git on Windows', (t) => {
  const root = windowsFixture(t);
  const commit = () => tryExecGitSyncInProcess(root, ['-c', 'user.name=T', '-c', 'user.email=t@localhost', 'commit', '-qam', 'edit'], env);
  writeFileSync(join(root, 'src/lib/a.txt'), 'b\r\n');
  assert.equal(commit(), '');
  writeFileSync(join(root, 'src/.gitattributes'), '* text=auto\n');
  writeFileSync(join(root, 'src/lib/a.txt'), 'c\r\n');
  assert.equal(commit(), undefined);
});

test('nested .gitattributes sends add, checkout and restore to git on Windows', (t) => {
  const root = windowsFixture(t);
  const commands = ['add', 'checkout', 'restore'].map((name) => [name, '--', 'src/lib/a.txt']);
  for (const command of commands) assert.equal(tryExecGitSyncInProcess(root, command, env), '', command[0]);
  writeFileSync(join(root, 'src/lib/a.txt'), 'b\r\n');
  writeFileSync(join(root, 'src/.gitattributes'), '* text=auto\n*.txt text eol=crlf\n');
  for (const command of commands) assert.equal(tryExecGitSyncInProcess(root, command, env), undefined, command[0]);
});

test('trees with 8.3 short names are not checked out in-process on Windows', (t) => {
  const root = windowsFixture(t);
  const git = (...args: string[]) => tryExecGitSyncInProcess(root, args, env);
  const base = git('rev-parse', 'HEAD')?.trim() ?? '';
  writeFileSync(join(root, 'PROGRA~1'), 'x\n');
  git('add', 'PROGRA~1');
  git('-c', 'user.name=T', '-c', 'user.email=t@localhost', 'commit', '-qm', 'short');
  assert.equal(git('switch', '--detach', base), '');
  for (const command of ['switch', 'checkout']) assert.equal(git(command, 'main'), undefined);
});

test('archives with unsafe Windows names are not unpacked in-process', async (t) => {
  const root = windowsFixture(t);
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
