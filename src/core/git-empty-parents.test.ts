import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

const removedFiles = ['deep/a/b/last.txt', 'deep/two.txt', 'holds/last.txt', 'pair/gone/last.txt'];
const divergedCommands = [
  ['merge', '--no-edit', 'main'],
  ['cherry-pick', 'main'],
  ['rebase', '-q', 'main'],
] as const;

function makeRepository(temp: string) {
  const root = realpathSync(temp);
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  for (const dir of [repo, home]) mkdirSync(dir);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  };
  const git = (...args: readonly string[]) => tryExecGitSyncInProcess(
    repo,
    ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args],
    env,
  );
  const commit = (message: string): string => {
    const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message }));
    assert.ok(sha !== undefined);
    return sha;
  };
  const write = (path: string, text = `${path}\n`): void => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  return { repo, git, commit, write };
}

function prepareHistory(temp: string) {
  const { repo, git, commit, write } = makeRepository(temp);
  assert.equal(git('init', '-q', '-b', 'main', '--object-format=sha1'), '');
  for (const path of [...removedFiles, 'pair/keep.txt']) write(path);
  const base = commit('base');
  for (const path of removedFiles) rmSync(join(repo, path));
  const main = commit('main');
  assert.equal(git('checkout', '-q', '-b', 'topic', base), '');
  write('topic.txt');
  const topic = commit('topic');
  return { repo, base, main, topic };
}

const createRoot = () => mkdtempSync(join(tmpdir(), 'svega-empty-parents-'));
const cleanup = (root: string) => rmSync(root, { recursive: true, force: true });
let templateRoot: string | undefined;
let history: ReturnType<typeof prepareHistory>;
before(() => {
  templateRoot = createRoot();
  history = prepareHistory(templateRoot);
});
after(() => {
  if (templateRoot !== undefined) cleanup(templateRoot);
});

function makeFixture(t: TestContext) {
  const root = createRoot();
  t.after(() => cleanup(root));
  const { repo, git, write } = makeRepository(root);
  const { base, main, topic } = history;
  cpSync(history.repo, repo, { recursive: true });
  const layout = () => readdirSync(repo, { recursive: true })
    .map((path) => String(path).split(sep).join('/'))
    .filter((path) => path !== '.git' && !path.startsWith('.git/'))
    .sort();
  const readGit = (path: string) => readFileSync(join(repo, '.git', path), 'latin1');
  const state = () => ({
    files: layout().map((path) => {
      const full = join(repo, path);
      return { path, text: lstatSync(full).isFile() ? readFileSync(full, 'utf8') : null };
    }),
    git: ['index', 'HEAD', 'refs/heads/main', 'refs/heads/topic'].map(readGit),
  });
  return { repo, git, write, base, main, topic, layout, readGit, state };
}

test('tree updates remove only the emptied parents of deleted tracked files', (t) => {
  const { repo, git, base, main, topic, layout, readGit } = makeFixture(t);
  const cases = [
    { start: base, command: ['merge', '--no-edit', 'main'] },
    ...divergedCommands.map((command) => ({ start: topic, command })),
  ];
  for (const { start, command } of cases) {
    const label = `${command[0]} from ${start === base ? 'base' : 'topic'}`;
    assert.equal(git('reset', '-q', '--hard', start), '', label);
    for (const path of ['holds/empty', 'unrelated/empty']) mkdirSync(join(repo, path), { recursive: true });

    assert.notEqual(git(...command), undefined, label);
    assert.deepEqual(layout(), [
      'holds', 'holds/empty', 'pair', 'pair/keep.txt',
      ...(start === topic ? ['topic.txt'] : []),
      'unrelated', 'unrelated/empty',
    ], label);
    assert.equal(readFileSync(join(repo, 'pair', 'keep.txt'), 'utf8'), 'pair/keep.txt\n', label);

    const index = readGit('index');
    assert.ok(index.includes('pair/keep.txt\0'), label);
    for (const path of removedFiles) assert.equal(index.includes(`${path}\0`), false, `${label} ${path}`);
    assert.equal(readGit('HEAD'), 'ref: refs/heads/topic\n', label);
    assert.equal(readGit('refs/heads/main'), `${main}\n`, label);
    const tip = readGit('refs/heads/topic').trim();
    if (start === base) assert.equal(tip, main, label);
    else assert.ok(tip !== topic && tip !== main, label);
  }
});

test('untracked siblings and local edits reach native Git with nothing removed', (t) => {
  const { repo, git, write, state } = makeFixture(t);
  const clean = state();
  for (const path of ['deep/a/b/extra.txt', 'deep/a/b/last.txt']) {
    write(path, 'local\n');
    const before = state();
    for (const command of divergedCommands) {
      const label = `${command[0]} ${path}`;
      assert.equal(git(...command), undefined, label);
      assert.deepEqual(state(), before, label);
    }
    if (removedFiles.includes(path)) write(path);
    else rmSync(join(repo, path));
    assert.deepEqual(state(), clean, path);
  }
});

test('a parent that cannot be removed does not stop the merge', (t) => {
  const { repo, git, topic, readGit } = makeFixture(t);
  const readOnly = join(repo, 'deep', 'a');
  chmodSync(readOnly, 0o555);
  try {
    assert.notEqual(git('merge', '--no-edit', 'main'), undefined);
    assert.equal(existsSync(join(readOnly, 'b', 'last.txt')), false);
    assert.equal(existsSync(join(repo, 'pair', 'gone')), false);
    assert.notEqual(readGit('refs/heads/topic').trim(), topic);
  } finally {
    if (existsSync(readOnly)) chmodSync(readOnly, 0o755);
  }
});
