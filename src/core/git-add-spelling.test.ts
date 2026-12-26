import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tryExecGitSyncInProcess, tryListWorktreeFilesFast } from './git.js';
import { withAmbientEnv } from './signing-env.js';

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

test('decomposed names decline staging and fallback discovery without writes', async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-add-spelling-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => tryExecGitSyncInProcess(repo, args, env);
  const stored = () => ({
    index: readFileSync(join(repo, '.git', 'index')),
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
  });
  assert.notEqual(git('init', '-q', '-b', 'main'), undefined);
  mkdirSync(join(repo, 'dir'));
  writeFileSync(join(repo, 'valid.txt'), 'valid\n');
  writeFileSync(join(repo, 'dir', 'が.txt'.normalize('NFC')), 'composed\n');
  assert.equal(git('add', '--', 'valid.txt', 'dir'), '');
  writeFileSync(join(repo, 'valid.txt'), 'changed\n');
  writeFileSync(join(repo, 'plain.txt'), 'plain\n');
  assert.deepEqual(await tryListWorktreeFilesFast(repo, 'untracked'), ['plain.txt']);

  for (const sample of ['が', 'é']) {
    const name = `${sample}.txt`.normalize('NFD');
    const folder = sample.normalize('NFD');
    mkdirSync(join(repo, 'dir', folder));
    writeFileSync(join(repo, 'dir', folder, 'inner.txt'), 'inner\n');
    writeFileSync(join(repo, name), 'decomposed\n');
    const before = stored();
    assert.equal(git('add', '--', 'valid.txt', name), undefined);
    assert.equal(git('add', '-f', '--', 'valid.txt', name), undefined);
    assert.equal(git('add', '--', 'valid.txt', `dir/${folder}`), undefined);
    assert.equal(git('add', '--', 'valid.txt', 'dir'), undefined);
    assert.deepEqual(stored(), before);
    assert.equal(await tryListWorktreeFilesFast(repo, 'untracked'), undefined);
    assert.equal(await tryListWorktreeFilesFast(repo, 'cached-and-others'), undefined);
    rmSync(join(repo, name));
    rmSync(join(repo, 'dir', folder), { recursive: true });
  }

  assert.equal(git('add', '--', 'valid.txt', 'plain.txt', 'dir'), '');
});

test('fallback discovery reports decomposed names in the configured spelling beside an ASCII index', async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-list-spelling-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => tryExecGitSyncInProcess(repo, args, env);
  const list = (mode: 'untracked' | 'cached-and-others') =>
    withAmbientEnv(env, () => tryListWorktreeFilesFast(repo, mode));
  const names = ['é.txt', 'が/inner.txt'];
  const literal = names.map((name) => name.normalize('NFD'));
  const composed = names.map((name) => name.normalize('NFC'));
  const byDefault = process.platform === 'darwin' ? composed : literal;
  assert.notEqual(git('init', '-q', '-b', 'main'), undefined);
  writeFileSync(join(repo, 'plain.txt'), 'plain\n');
  assert.equal(git('add', '--', 'plain.txt'), '');
  mkdirSync(join(repo, 'が'.normalize('NFD')));
  for (const name of literal) writeFileSync(join(repo, name), 'decomposed\n');

  assert.deepEqual(await list('untracked'), [...byDefault].sort());
  assert.deepEqual(await list('cached-and-others'), ['plain.txt', ...byDefault].sort());

  assert.equal(git('config', 'core.precomposeunicode', 'false'), '');
  assert.deepEqual(await list('untracked'), [...literal].sort());
  assert.deepEqual(await list('cached-and-others'), ['plain.txt', ...literal].sort());

  writeFileSync(join(repo, '.gitignore'), 'skip.txt\n');
  assert.deepEqual(await list('untracked'), ['.gitignore', ...literal].sort());
  writeFileSync(join(repo, '.gitignore'), `${'é.txt'.normalize('NFC')}\n`);
  assert.equal(await list('untracked'), undefined);
});
