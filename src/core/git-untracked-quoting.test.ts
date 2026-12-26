import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { execGit, plainNameLines, tryExecGitSyncInProcess } from './git.js';
import { withAmbientEnv } from './signing-env.js';

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

test('untracked text output is answered in process only for names Git never quotes', () => {
  assert.equal(plainNameLines([]), '');
  assert.equal(plainNameLines(['a.txt', 'dir/two words.txt', "~!#$%&'()*.txt"]), "a.txt\ndir/two words.txt\n~!#$%&'()*.txt\n");
  for (const name of ['が.txt', 'café.txt', 'cafe\u0301.txt', '😀.txt', '\u0080', 'tab\t.txt', 'line\n.txt', 'del\x7f', 'quote".txt', 'back\\slash']) {
    assert.equal(plainNameLines(['a.txt', name, 'z.txt']), undefined, JSON.stringify(name));
  }
});

test('untracked listing keeps plain text lines and raw zero-terminated names', async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-untracked-quoting-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => tryExecGitSyncInProcess(repo, args, env);
  const list = (...flags: string[]) =>
    withAmbientEnv(env, () => execGit(repo, ['ls-files', '--others', '--exclude-standard', ...flags]));
  assert.notEqual(git('init', '-q', '-b', 'main'), undefined);
  writeFileSync(join(repo, 'tracked.txt'), 'tracked\n');
  assert.equal(git('add', '--', 'tracked.txt'), '');
  writeFileSync(join(repo, 'plain.txt'), 'plain\n');
  writeFileSync(join(repo, 'two words.txt'), 'words\n');
  assert.equal(await list(), 'plain.txt\ntwo words.txt\n');

  const names = ['café.txt', 'が.txt'].map((name) => name.normalize('NFC'));
  for (const name of names) writeFileSync(join(repo, name), 'named\n');
  assert.equal(await list('-z'), `${[names[0], 'plain.txt', 'two words.txt', names[1]].join('\0')}\0`);
});
