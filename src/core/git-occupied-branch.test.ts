import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

type ObjectFormat = 'sha1' | 'sha256';
type WorktreeName = 'repo' | 'linked' | 'peer';

function createWorktrees(t: TestContext, format: ObjectFormat) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-occupied-branch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const common = join(repo, '.git');
  const plain: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: join(root, 'home'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  };
  const custom: NodeJS.ProcessEnv = { ...plain, GIT_CONFIG_GLOBAL: join(root, 'profile') };
  const inert: NodeJS.ProcessEnv = { ...plain, GIT_CONFIG_GLOBAL: join(root, 'inert-profile') };
  writeFileSync(join(root, 'profile'), '[core]\n\tautocrlf = false\n');
  writeFileSync(join(root, 'inert-profile'), '[core]\n\tignorecase = false\n');
  mkdirSync(repo);
  assert.equal(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main', `--object-format=${format}`], plain), '');

  const commit = (text: string): string => {
    writeFileSync(join(repo, 'tracked.txt'), text);
    const sha = withAmbientEnv(plain, () => tryCommitAllLooseSync(repo, { message: 'Save' }));
    assert.ok(sha !== undefined);
    return sha;
  };
  const gitDir = (name: WorktreeName): string => name === 'repo' ? common : join(common, 'worktrees', name);
  const setBranch = (branch: string, sha: string): void => writeFileSync(join(common, 'refs', 'heads', branch), `${sha}\n`);

  const first = commit('first\n');
  const firstIndex = readFileSync(join(common, 'index'));
  const second = commit('second\n');
  setBranch('main', first);
  writeFileSync(join(repo, 'tracked.txt'), 'first\n');
  writeFileSync(join(common, 'index'), firstIndex);

  for (const name of ['linked', 'peer'] as const) {
    const admin = gitDir(name);
    mkdirSync(join(root, name));
    mkdirSync(admin, { recursive: true });
    setBranch(name, first);
    writeFileSync(join(admin, 'gitdir'), `${join(root, name, '.git')}\n`);
    writeFileSync(join(admin, 'commondir'), '../..\n');
    writeFileSync(join(admin, 'HEAD'), `ref: refs/heads/${name}\n`);
    writeFileSync(join(admin, 'index'), firstIndex);
    writeFileSync(join(root, name, '.git'), `gitdir: ${admin}\n`);
    writeFileSync(join(root, name, 'tracked.txt'), 'first\n');
  }

  const head = (name: WorktreeName): string => readFileSync(join(gitDir(name), 'HEAD'), 'utf8').trim();
  const text = (name: WorktreeName): string => readFileSync(join(root, name, 'tracked.txt'), 'utf8');
  const stored = (name: WorktreeName) => ({
    head: head(name),
    text: text(name),
    files: readdirSync(join(root, name)).sort(),
    index: readFileSync(join(gitDir(name), 'index')),
    objects: readdirSync(join(common, 'objects'), { recursive: true }).sort(),
    branches: readdirSync(join(common, 'refs', 'heads')).sort(),
  });
  const run = (name: WorktreeName, env: NodeJS.ProcessEnv, ...args: string[]): string | undefined =>
    tryExecGitSyncInProcess(join(root, name), args, env);
  return { plain, custom, inert, first, second, gitDir, setBranch, head, text, stored, run };
}

for (const format of ['sha1', 'sha256'] as const) {
  test(`${format} switches decline a branch held by another worktree and keep free targets in process`, (t) => {
    const { plain, custom, inert, first, second, setBranch, head, text, stored, run } = createWorktrees(t, format);
    const windows = process.platform === 'win32';
    const routes = format === 'sha1'
      ? [{ command: 'switch', profile: 'plain', env: plain }, { command: 'checkout', profile: 'custom', env: custom }]
      : [{ command: 'checkout', profile: 'plain', env: plain }];
    const occupied = [['linked', 'main'], ['repo', 'linked'], ['linked', 'peer']] as const;

    for (const [mover, branch] of occupied) {
      for (const target of [first, second]) {
        setBranch(branch, target);
        const before = stored(mover);
        const label = `${mover} to ${branch} with ${target === first ? 'the same' : 'a different'} tree`;
        for (const { command, profile, env } of routes) {
          assert.equal(run(mover, env, command, '-q', branch), undefined, `${label}: ${command} ${profile}`);
        }
        assert.deepEqual(stored(mover), before, label);
      }
      setBranch(branch, first);
    }

    setBranch('free', second);
    setBranch('same', first);
    for (const { command, profile, env } of routes) {
      const steps = [
        { args: [command, '-q', 'free'], head: 'ref: refs/heads/free', text: 'second\n' },
        { args: [command, '-q', '--detach', 'main'], head: first, text: 'first\n' },
        { args: [command, '-q', 'same'], head: 'ref: refs/heads/same', text: 'first\n' },
        { args: [command, '-q', 'same'], head: 'ref: refs/heads/same', text: 'first\n' },
        {
          args: [command, '-q', command === 'switch' ? '-c' : '-b', `topic-${profile}`, 'free'],
          head: `ref: refs/heads/topic-${profile}`,
          text: 'second\n',
        },
        { args: [command, '-q', 'linked'], head: 'ref: refs/heads/linked', text: 'first\n' },
      ];
      const freeEnv = windows && profile === 'custom' ? inert : env;
      for (const step of steps) {
        const label = `${profile}: ${step.args.join(' ')}`;
        assert.equal(run('linked', freeEnv, ...step.args), '', label);
        assert.equal(head('linked'), step.head, label);
        assert.equal(text('linked'), step.text, label);
      }
    }

    const before = stored('linked');
    const label = 'autocrlf=false: checkout -q free';
    assert.equal(run('linked', custom, 'checkout', '-q', 'free'), windows ? undefined : '', label);
    const after = stored('linked');
    assert.equal(after.index.equals(before.index), windows, label);
    assert.deepEqual(after, windows
      ? before
      : { ...before, head: 'ref: refs/heads/free', text: 'second\n', index: after.index }, label);
  });
}

test('a switch declines when another worktree cannot rule out holding the branch', (t) => {
  const { plain, first, second, gitDir, setBranch, head, text, stored, run } = createWorktrees(t, 'sha1');
  setBranch('free', second);
  const primaryHead = join(gitDir('repo'), 'HEAD');
  const peerHead = join(gitDir('peer'), 'HEAD');
  const rebase = join(gitDir('peer'), 'rebase-merge');
  const states: Readonly<Record<string, () => void>> = {
    'missing peer HEAD': () => rmSync(peerHead),
    'unknown peer HEAD': () => writeFileSync(peerHead, 'unknown\n'),
    'unknown primary HEAD': () => writeFileSync(primaryHead, 'unknown\n'),
    'symbolic peer branch': () => setBranch('peer', 'ref: refs/heads/free'),
    'unfinished peer rebase': () => {
      writeFileSync(peerHead, `${first}\n`);
      mkdirSync(rebase);
    },
  };
  const before = stored('linked');
  for (const [name, apply] of Object.entries(states)) {
    apply();
    assert.equal(run('linked', plain, 'switch', '-q', 'free'), undefined, name);
    assert.deepEqual(stored('linked'), before, name);
    rmSync(rebase, { recursive: true, force: true });
    setBranch('peer', first);
    writeFileSync(primaryHead, 'ref: refs/heads/main\n');
    writeFileSync(peerHead, 'ref: refs/heads/peer\n');
  }

  rmSync(peerHead);
  assert.equal(run('linked', plain, 'switch', '-q', '--detach', 'main'), '');
  assert.equal(head('linked'), first);
  writeFileSync(peerHead, 'ref: refs/heads/peer\n');
  assert.equal(run('linked', plain, 'switch', '-q', 'free'), '');
  assert.equal(head('linked'), 'ref: refs/heads/free');
  assert.equal(text('linked'), 'second\n');

  const beforeLink = stored('linked');
  const mainRef = join(gitDir('repo'), 'refs', 'heads', 'main');
  unlinkSync(primaryHead);
  if (process.platform === 'win32') symlinkSync(join(gitDir('repo'), 'refs'), primaryHead, 'junction');
  else symlinkSync('refs/heads/main', primaryHead);
  assert.equal(run('linked', plain, 'switch', '-q', 'main'), undefined, 'another worktree has a linked HEAD');
  for (const args of [['linked'], ['--detach', 'linked'], ['-c', 'topic']]) {
    assert.equal(run('repo', plain, 'switch', '-q', ...args), undefined, `own HEAD is linked: ${args.join(' ')}`);
  }
  assert.deepEqual(stored('linked'), beforeLink);
  assert.equal(readFileSync(mainRef, 'utf8'), `${first}\n`);
  unlinkSync(primaryHead);
  writeFileSync(primaryHead, 'ref: refs/heads/main\n');
});
