import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tryExecGitSyncInProcess, tryExecGitWriteInProcess } from './git.js';
import { withAmbientEnv } from './signing-env.js';

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

test('local git config reads and appends match across entrypoints and refusals write nothing', async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-local-config-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => tryExecGitSyncInProcess(repo, args, env);
  const gitAsync = (...args: string[]) => withAmbientEnv(env, () => tryExecGitWriteInProcess(repo, args));
  assert.notEqual(git('init', '-q', '-b', 'main'), undefined);
  const path = join(repo, '.git', 'config');
  const stored = () => readFileSync(path, 'utf8');
  const base = [
    '[core]',
    '\trepositoryformatversion = 0',
    '[remote "origin"]',
    '\tpromisor = false',
    '[remote "upstream"]',
    '\tpromisor = upstream',
    '[remote "origin"]',
    '\tpromisor = true',
    '[remote "ORIGIN"]',
    '\tpromisor = other-case',
  ].join('\n');

  for (const run of [git, gitAsync]) {
    writeFileSync(path, base);
    assert.equal(await run('config', 'remote.origin.promisor'), 'true\n');
    assert.equal(await run('config', '--get', 'remote.origin.promisor'), 'true\n');
    assert.equal(stored(), base);
    assert.equal(await run('config', 'user.name', 'Ada Lovelace'), '');
    assert.equal(await run('config', '--local', 'core.autocrlf', 'input'), '');
    assert.equal(stored(), `${base}\n[user]\n\tname = Ada Lovelace\n[core]\n\tautocrlf = input\n`);
  }

  const read = ['config', 'remote.origin.promisor'];
  const write = ['config', 'user.name', 'Ada'];
  const included = `${base}\n[include]\n\tpath = other\n`;
  const refusals: readonly (readonly [string, readonly string[]])[] = [
    [base, ['config', 'user.name', 'a#b']],
    [base, ['config', 'user.name', ' padded ']],
    [base, ['config', 'core.editor', 'vi']],
    [base, ['config', 'core.filemode', 'false']],
    [base, ['config', '--global', 'user.name', 'Ada']],
    ['[remote.origin]\n\tpromisor = true\n', read],
    ['[remote "origin"\n\tpromisor = true\n', read],
    ['[remote "upstream"]\n\tpromisor = true\n', read],
    [included, read],
    [included, write],
    ['[extensions]\n\tworktreeConfig = true\n', write],
    ['', write],
  ];
  for (const [config, args] of refusals) {
    writeFileSync(path, config);
    assert.equal(git(...args), undefined, args.join(' '));
    assert.equal(stored(), config, args.join(' '));
  }
});
