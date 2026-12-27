import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryAddLinkedWorktreeInProcess, tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

const isolated: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const git = (...args: string[]) => (repo: string): string | undefined => tryExecGitSyncInProcess(repo, args);
const mainSha = (repo: string): string => readFileSync(join(repo, '.git', 'refs', 'heads', 'main'), 'utf8').trim();
const trackedText = (worktree: string): string => readFileSync(join(worktree, 'tracked.txt'), 'utf8');

const writes = {
  switchBranch: git('switch', '-q', 'main'),
  checkoutBranch: git('checkout', '-q', 'main'),
  checkoutNewBranch: git('checkout', '-q', '-b', 'topic', 'main'),
  checkoutPath: git('checkout', '--', 'tracked.txt'),
  fastForwardOnly: git('merge', '-q', '--ff-only', 'main'),
  fastForwardNoEdit: git('merge', '-q', '--no-edit', 'main'),
  linkedSync: git('worktree', 'add', '-q', '--detach', '../linkedSync', 'main'),
  linkedAsync: async (repo: string): Promise<string | undefined> => {
    const added = await tryAddLinkedWorktreeInProcess(repo, join(dirname(repo), 'linkedAsync'), null, mainSha(repo));
    return added ? '' : undefined;
  },
};

function createRepo(t: TestContext, format: 'sha1' | 'sha256' = 'sha1') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-checkout-attributes-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  assert.equal(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main', `--object-format=${format}`], isolated), '');
  const commit = (text: string): string => {
    writeFileSync(join(repo, 'tracked.txt'), text);
    const sha = withAmbientEnv(isolated, () => tryCommitAllLooseSync(repo, { message: 'Save' }));
    assert.ok(sha !== undefined);
    return sha;
  };
  const base = commit('first\n');
  commit('second\n');
  const returnToBase = git('checkout', '-q', '--detach', base);
  assert.equal(withAmbientEnv(isolated, () => returnToBase(repo)), '');
  assert.equal(trackedText(repo), 'first\n');
  const rules = (folder: string): void => {
    mkdirSync(join(root, folder, 'git'), { recursive: true });
    writeFileSync(join(root, folder, 'git', 'attributes'), '*.txt text eol=crlf\n');
  };
  return { root, repo, returnToBase, rules };
}

function stored(root: string, repo: string) {
  const gitDir = join(repo, '.git');
  return {
    folders: readdirSync(root).sort(),
    text: trackedText(repo),
    index: readFileSync(join(gitDir, 'index')),
    head: readFileSync(join(gitDir, 'HEAD'), 'utf8'),
    main: mainSha(repo),
    branches: readdirSync(join(gitDir, 'refs', 'heads')).sort(),
    linked: existsSync(join(gitDir, 'worktrees')),
  };
}

test('user attributes hand every checkout write to native Git before anything changes', async (t) => {
  const { root, repo, rules } = createRepo(t);
  rules(join('home', '.config'));
  rules('xdg');
  const before = stored(root, repo);
  const profiles: Readonly<Record<string, NodeJS.ProcessEnv>> = {
    home: { HOME: join(root, 'home') },
    xdg: { HOME: join(root, 'clean'), XDG_CONFIG_HOME: join(root, 'xdg') },
  };
  for (const [profile, settings] of Object.entries(profiles)) {
    for (const [name, write] of Object.entries(writes)) {
      assert.equal(await withAmbientEnv({ ...isolated, ...settings }, () => write(repo)), undefined, `${profile}: ${name}`);
    }
    assert.deepEqual(stored(root, repo), before, profile);
  }
});

test('clean user settings keep every checkout write in process', async (t) => {
  const { root, repo, returnToBase } = createRepo(t);
  const env = { ...isolated, HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'xdg') };
  for (const name of ['switchBranch', 'checkoutBranch', 'checkoutNewBranch', 'fastForwardOnly', 'fastForwardNoEdit'] as const) {
    assert.equal(withAmbientEnv(env, () => writes[name](repo)), '', name);
    assert.equal(trackedText(repo), 'second\n', name);
    assert.equal(withAmbientEnv(env, () => returnToBase(repo)), '', name);
    assert.equal(trackedText(repo), 'first\n', name);
  }
  writeFileSync(join(repo, 'tracked.txt'), 'local\n');
  assert.equal(withAmbientEnv(env, () => writes.checkoutPath(repo)), '');
  assert.equal(trackedText(repo), 'first\n');
  for (const name of ['linkedAsync', 'linkedSync'] as const) {
    assert.equal(await withAmbientEnv(env, () => writes[name](repo)), '', name);
    assert.equal(trackedText(join(root, name)), 'second\n', name);
  }
});

test('user attributes hand a SHA-256 branch switch to native Git before anything changes', (t) => {
  const { root, repo, rules } = createRepo(t, 'sha256');
  rules(join('home', '.config'));
  const before = stored(root, repo);
  assert.equal(withAmbientEnv({ ...isolated, HOME: join(root, 'home') }, () => writes.switchBranch(repo)), undefined);
  assert.deepEqual(stored(root, repo), before);
  assert.equal(withAmbientEnv({ ...isolated, HOME: join(root, 'clean') }, () => writes.switchBranch(repo)), '');
  assert.equal(trackedText(repo), 'second\n');
});
