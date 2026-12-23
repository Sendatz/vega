import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { execGit } from './core/git.js';
import { parsePackSource, tryUnpackSimpleTarGzInProcess } from './core/pack-sources.js';
import { withAmbientEnv } from './core/signing-env.js';
import { commit, env, windowsFixture, windowsRoot } from './windows-inprocess.test.fixture.js';

test('file URLs keep POSIX pack paths and reject invalid escapes on Windows', (t) => {
  windowsRoot(t);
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

test('archives with unsafe Windows names are not unpacked in-process', async (t) => {
  const root = windowsRoot(t);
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
