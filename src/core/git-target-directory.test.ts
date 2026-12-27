import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after, before } from 'node:test';
import { tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

type Branch = 'start' | 'topic';

const baseFiles = {
  'a.txt': 'before\n',
  'gone.txt': 'gone\n',
  'old/f.txt': 'old\n',
  'z/f.txt': 'inside\n',
};

const createRoot = () => mkdtempSync(join(tmpdir(), 'svega-target-directory-'));
const cleanup = (root: string) => rmSync(root, { recursive: true, force: true });

function makeHistory(temp: string, format: 'sha1' | 'sha256' = 'sha1') {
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
  const plainGit = (...args: readonly string[]) => tryExecGitSyncInProcess(repo, args, env);
  const git = (...args: readonly string[]) => plainGit('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args);
  const commit = (message: string): string => {
    const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message }));
    assert.ok(sha !== undefined);
    return sha;
  };
  const put = (path: string, content: string | Buffer): void => writeFileSync(join(repo, path), content);
  const write = (path: string, content: string): void => {
    if (path.includes('/')) mkdirSync(dirname(join(repo, path)), { recursive: true });
    put(path, content);
  };
  const read = (path: string): string => readFileSync(join(repo, path), 'latin1');
  const remove = (path: string): void => rmSync(join(repo, path), { recursive: true, force: true });
  const writeBaseFiles = (): void => {
    for (const [path, text] of Object.entries(baseFiles)) write(path, text);
  };

  assert.equal(plainGit('init', '-q', '-b', 'start', `--object-format=${format}`), '');
  writeBaseFiles();
  const base = commit('base');
  const startIndex = readFileSync(join(repo, '.git', 'index'));
  assert.equal(plainGit('checkout', '-q', '-b', 'topic'), '');
  write('topic.txt', 'topic\n');
  const topic = commit('topic');
  const topicIndex = readFileSync(join(repo, '.git', 'index'));

  const place = (branch: Branch): void => {
    for (const name of readdirSync(repo)) if (name !== '.git' && !(name in baseFiles)) remove(name);
    writeBaseFiles();
    if (branch === 'topic') write('topic.txt', 'topic\n');
    put('.git/index', branch === 'topic' ? topicIndex : startIndex);
    put('.git/HEAD', `ref: refs/heads/${branch}\n`);
    put('.git/refs/heads/start', `${base}\n`);
    put('.git/refs/heads/topic', `${topic}\n`);
  };

  remove('topic.txt');
  put('.git/HEAD', 'ref: refs/heads/start\n');
  assert.equal(plainGit('checkout', '-q', '-b', 'main'), '');
  for (const path of ['gone.txt', 'old', 'z']) remove(path);
  write('a.txt', 'after\n');
  write('new', 'new\n');
  write('sub/late.txt', 'late\n');
  write('z', 'file\n');
  const main = commit('main');

  const state = () => [
    'a.txt', 'gone.txt', '.git/index', '.git/HEAD', '.git/refs/heads/start', '.git/refs/heads/topic', '.git/refs/heads/main',
  ].map(read);
  const assertUpdated = (label: string): void => {
    assert.deepEqual(['a.txt', 'new', 'sub/late.txt', 'z'].map(read), ['after\n', 'new\n', 'late\n', 'file\n'], label);
    for (const path of ['gone.txt', 'old']) assert.equal(existsSync(join(repo, path)), false, `${label} ${path}`);
    const index = read('.git/index');
    assert.ok(index.includes('sub/late.txt\0'), label);
    assert.equal(index.includes('z/f.txt\0'), false, label);
  };
  const assertDeclinesEmpty = (blocker: string, command: readonly string[], expected: readonly string[]): void => {
    const label = `${command.join(' ')} with ${blocker}`;
    mkdirSync(join(repo, blocker));
    assert.equal(git(...command), undefined, label);
    assert.deepEqual(state(), expected, label);
    assert.deepEqual(readdirSync(join(repo, blocker)), [], label);
    remove(blocker);
  };
  return { base, topic, main, plainGit, git, write, read, remove, place, state, assertUpdated, assertDeclinesEmpty };
}

let sharedRoot: string | undefined;
let history: ReturnType<typeof makeHistory>;
before(() => {
  sharedRoot = createRoot();
  history = makeHistory(sharedRoot);
});
after(() => {
  if (sharedRoot !== undefined) cleanup(sharedRoot);
});

test('an empty local directory in the way reaches native Git before any tracked change', () => {
  const { place, state, assertDeclinesEmpty } = history;
  const cases = {
    start: [
      ['new', ['switch', '-q', 'main']],
      ['z/empty', ['switch', '-q', 'main']],
      ['z/empty', ['merge', '--ff-only', 'main']],
      ['new', ['merge', '--no-edit', 'main']],
    ],
    topic: [
      ['z/empty', ['merge', '--no-edit', 'main']],
      ['new', ['cherry-pick', 'main']],
      ['z/empty', ['rebase', '-q', 'main']],
      ['new', ['reset', '-q', '--hard', 'main']],
    ],
  } as const;
  for (const branch of ['start', 'topic'] as const) {
    place(branch);
    const expected = state();
    for (const [blocker, command] of cases[branch]) assertDeclinesEmpty(blocker, command, expected);
  }
});

test('a hard reset keeps local edits and blocking paths for native Git, then succeeds once they are gone', () => {
  const { main, plainGit, git, write, read, remove, place, state, assertUpdated } = history;
  place('topic');
  write('a.txt', 'staged\n');
  assert.equal(plainGit('add', '--', 'a.txt'), '');
  write('a.txt', 'later unstaged\n');
  const expected = state();
  const reset = ['reset', '-q', '--hard', 'main'];
  const blockers = [
    { path: 'new/kept.txt', clear: 'new' },
    { path: 'z/kept.txt', clear: 'z/kept.txt' },
    { path: 'sub', clear: 'sub' },
    { path: 'old', clear: 'old' },
  ];
  for (const { path, clear } of blockers) {
    remove(path);
    write(path, 'kept\n');
    assert.equal(git(...reset), undefined, path);
    assert.deepEqual(state(), expected, path);
    assert.equal(read(path), 'kept\n', path);
    remove(clear);
  }
  assert.equal(git(...reset), '');
  assertUpdated('reset');
  assert.equal(read('.git/refs/heads/topic'), `${main}\n`);
});

test('a directory holding only removed tracked files is still replaced by a file in process', () => {
  const { base, topic, main, git, read, place, assertUpdated } = history;
  const cases = [
    { branch: 'start', command: ['switch', '-q', 'main'] },
    { branch: 'start', command: ['merge', '--ff-only', 'main'] },
    { branch: 'topic', command: ['merge', '--no-edit', 'main'] },
    { branch: 'topic', command: ['rebase', '-q', 'main'] },
  ] as const;
  for (const { branch, command } of cases) {
    const label = `${command.join(' ')} from ${branch}`;
    place(branch);
    assert.notEqual(git(...command), undefined, label);
    assertUpdated(label);
    const switched = command[0] === 'switch';
    assert.equal(read('.git/HEAD'), `ref: refs/heads/${switched ? 'main' : branch}\n`, label);
    const tip = read(`.git/refs/heads/${branch}`).trim();
    if (branch === 'start') assert.equal(tip, switched ? base : main, label);
    else assert.ok(tip !== topic && tip !== main, label);
  }
});

test('a SHA-256 switch leaves blocking directories to native Git and still replaces a clean one', (t) => {
  const root = createRoot();
  t.after(() => cleanup(root));
  const { git, read, place, state, assertUpdated, assertDeclinesEmpty } = makeHistory(root, 'sha256');
  const command = ['switch', '-q', 'main'];
  place('start');
  const expected = state();
  for (const blocker of ['new', 'z/empty']) assertDeclinesEmpty(blocker, command, expected);
  assert.equal(git(...command), '');
  assertUpdated('sha256 switch');
  assert.equal(read('.git/HEAD'), 'ref: refs/heads/main\n');
});
