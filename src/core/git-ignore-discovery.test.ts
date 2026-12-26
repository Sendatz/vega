import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { computeChangedScope, tryExecGitSyncInProcess, tryListWorktreeFilesFast } from './git.js';
import { withAmbientEnv } from './signing-env.js';

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};
const tracked = 'a/skip/child/already.txt';
const candidate = 'a/skip/child/candidate.txt';
const spaced = 'b/ skip';
const nested = 'b/skip/new.txt';
const untracked = [candidate, spaced, nested, 'skip', 'visible.md'];

function write(repo: string, path: string, text: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

function makeRepo(t: TestContext, caseSensitive = false): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-ignore-discovery-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => tryExecGitSyncInProcess(repo, args, env);
  assert.notEqual(git('init', '-q', '-b', 'main'), undefined);
  if (caseSensitive) {
    const config = readFileSync(join(repo, '.git', 'config'), 'utf8').replace(/^\s*ignorecase = .*\n/m, '');
    write(repo, '.git/config', config.replace('[core]\n', '[core]\n\tignorecase = false\n'));
  }
  write(repo, tracked, 'one\n');
  assert.equal(git('add', '--', tracked), '');
  assert.equal(git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'), '');
  write(repo, tracked, 'one\ntwo\n');
  for (const path of untracked) write(repo, path, 'one\ntwo\n');
  return repo;
}

function list(repo: string, mode: 'untracked' | 'cached-and-others') {
  return withAmbientEnv(env, () => tryListWorktreeFilesFast(repo, mode));
}

function visibleBeside(hidden: readonly string[]): string[] {
  return ['.gitignore', ...untracked.filter((path) => !hidden.includes(path))].sort();
}

async function assertScope(repo: string, visible: readonly string[], label: string): Promise<void> {
  const scope = await withAmbientEnv(env, () => computeChangedScope(repo));
  const changed = [...visible, tracked].sort();
  assert.deepEqual(scope.changedFiles, changed, label);
  assert.deepEqual([...scope.changedLines.keys()].sort(), changed, label);
  for (const path of visible.filter((name) => name !== '.gitignore')) {
    assert.deepEqual(scope.changedLines.get(path), [{ start: 1, end: 2 }], `${label}: ${path}`);
  }
  assert.deepEqual(scope.changedLines.get(tracked), [{ start: 2, end: 2 }], label);
}

test('literal root rules select the same files for listing and changed scope', async (t) => {
  const repo = makeRepo(t);
  const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['skip/', [candidate, nested]],
    ['skip  ', [candidate, nested, 'skip']],
    ['/skip\r', ['skip']],
    ['b/skip', [nested]],
  ];
  for (const [rule, hidden] of cases) {
    const label = JSON.stringify(rule);
    const visible = visibleBeside(hidden);
    write(repo, '.gitignore', `${rule}\n`);
    assert.deepEqual(await list(repo, 'untracked'), visible, label);
    assert.deepEqual(await list(repo, 'cached-and-others'), [...visible, tracked].sort(), label);
    await assertScope(repo, visible, label);
  }

  for (const rule of [' skip', 'SKIP']) {
    write(repo, '.gitignore', `${rule}\n`);
    assert.equal(await list(repo, 'untracked'), undefined, JSON.stringify(rule));
  }
});

test('case-sensitive discovery keeps other spellings visible and anchors rules in info/exclude', async (t) => {
  const repo = makeRepo(t, true);
  write(repo, '.gitignore', 'SKIP\n');
  assert.deepEqual(await list(repo, 'untracked'), visibleBeside([]));
  write(repo, '.git/info/exclude', '/skip\n');
  await assertScope(repo, visibleBeside(['skip']), 'info/exclude');
});

test('staging delegates nested directory rules containing line separators before writing the index', (t) => {
  const repo = makeRepo(t);
  const indexPath = join(repo, '.git', 'index');
  const initialIndex = readFileSync(indexPath);
  for (const code of [0x0d, 0x2028, 0x2029]) {
    write(repo, '.gitignore', `a/x${String.fromCharCode(code)}y/\n`);
    for (const path of ['visible.md', 'b']) {
      const label = `U+${code.toString(16)}: ${path}`;
      assert.equal(tryExecGitSyncInProcess(repo, ['add', '--', path], env), undefined, label);
      assert.deepEqual(readFileSync(indexPath), initialIndex, label);
    }
  }
});
