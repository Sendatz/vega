import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkoutKeepingFile, execFixtureGit, isFixtureSetupCommand } from './git-setup.test.fixture.js';

function createRepo(t: TestContext, format: 'sha1' | 'sha256' = 'sha1') {
  const temp = mkdtempSync(join(tmpdir(), 'svega-git-setup-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = realpathSync(temp);
  const repo = join(root, 'repo');
  execFixtureGit(root, ['init', '--template=', '-qb', 'main', `--object-format=${format}`, repo]);
  const git = (...args: string[]) => execFixtureGit(repo, [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ]).trim();
  const read = (path: string) => readFileSync(join(repo, path), 'utf8');
  const commit = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) writeFileSync(join(repo, path), content);
    git('add', ...Object.keys(files));
    git('commit', '-qm', 'fixture change');
    return git('rev-parse', 'HEAD');
  };
  return { repo, git, read, commit };
}

test('fixture setup builds and detaches from a merged rename in both object formats', (t) => {
  for (const format of ['sha1', 'sha256'] as const) {
    const { repo, git, read, commit } = createRepo(t, format);
    commit({ 'old.txt': 'true' });
    git('switch', '-qc', 'feature');
    git('mv', 'old.txt', 'new.txt');
    git('commit', '-qm', 'rename');
    git('switch', '-q', 'main');
    const trunk = commit({ 'main.txt': 'trunk' });
    git('merge', '-q', '--no-ff', '-m', 'merge', 'feature');

    assert.equal(trunk.length, format === 'sha256' ? 64 : 40);
    assert.equal(git('rev-parse', 'HEAD^1'), trunk, format);
    assert.equal(read('new.txt'), 'true', format);
    assert.equal(read('main.txt'), 'trunk', format);
    assert.equal(existsSync(join(repo, 'old.txt')), false, format);

    git('switch', '-q', '--detach', trunk);
    assert.equal(read('.git/HEAD'), `${trunk}\n`, format);
    assert.equal(read('old.txt'), 'true', format);
    assert.equal(existsSync(join(repo, 'new.txt')), false, format);
  }
});

test('keeping one file across a checkout stages only that file for the next commit', (t) => {
  const { repo, git, read, commit } = createRepo(t);
  const base = commit({ 'kept.txt': 'base\n', 'other.txt': 'base\n' });
  const head = commit({ 'kept.txt': 'head\n', 'other.txt': 'head\n' });
  checkoutKeepingFile(repo, base, 'kept.txt');
  assert.equal(read('.git/HEAD'), `${base}\n`);
  git('commit', '-qm', 'kept only');
  const kept = git('rev-parse', 'HEAD');
  assert.ok(kept !== base && kept !== head);
  assert.equal(git('rev-parse', 'HEAD^1'), base);

  git('checkout', '--detach', base);
  assert.deepEqual([read('kept.txt'), read('other.txt')], ['base\n', 'base\n']);
  git('checkout', '--detach', kept);
  assert.deepEqual([read('kept.txt'), read('other.txt')], ['head\n', 'base\n']);
});

test('unsupported setup commands fail explicitly and leave the repository unchanged', (t) => {
  const { repo, read, commit } = createRepo(t);
  commit({ 'a.txt': 'a\n' });
  const state = () => ['.git/HEAD', '.git/refs/heads/main', 'a.txt'].map(read)
    .concat(readFileSync(join(repo, '.git', 'index'), 'base64'));
  const before = state();
  for (const command of ['checkout', 'switch', 'restore', 'rebase', 'mv', 'merge', 'reset', 'cherry-pick', 'clean', 'rm']) {
    const args = [command, '--unsupported-fixture-option'];
    assert.equal(isFixtureSetupCommand(args), true, command);
    assert.throws(() => execFixtureGit(repo, args), {
      message: `Fixture Git cannot run in process: git ${args.join(' ')}`,
    });
    assert.deepEqual(state(), before, command);
  }
  for (const args of [[], ['commit', '-qm', 'merge'], ['rev-parse', 'HEAD']]) {
    assert.equal(isFixtureSetupCommand(args), false, args.join(' '));
  }
});
