import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

type ObjectFormat = 'sha1' | 'sha256';
type WorktreeName = 'repo' | 'linked';

const pausedStates = [
  { name: 'MERGE_HEAD', file: 'MERGE_HEAD' },
  { name: 'CHERRY_PICK_HEAD', file: 'CHERRY_PICK_HEAD' },
  { name: 'REVERT_HEAD', file: 'REVERT_HEAD' },
  { name: 'rebase-merge', file: 'rebase-merge/onto' },
  { name: 'rebase-apply', file: 'rebase-apply/onto' },
  { name: 'sequencer', file: 'sequencer/todo' },
] as const;

function createWorktrees(t: TestContext, format: ObjectFormat) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-paused-switch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const common = join(repo, '.git');
  const admin = join(common, 'worktrees', 'linked');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: join(root, 'home'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  };
  mkdirSync(repo);
  assert.equal(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main', `--object-format=${format}`], env), '');

  const commit = (text: string): string => {
    writeFileSync(join(repo, 'tracked.txt'), text);
    const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: 'Save' }));
    assert.ok(sha !== undefined);
    return sha;
  };
  const gitDir = (name: WorktreeName): string => name === 'repo' ? common : admin;
  const setBranch = (branch: string, sha: string): void => writeFileSync(join(common, 'refs', 'heads', branch), `${sha}\n`);

  const first = commit('first\n');
  const firstIndex = readFileSync(join(common, 'index'));
  const second = commit('second\n');
  writeFileSync(join(repo, 'tracked.txt'), 'first\n');
  writeFileSync(join(common, 'index'), firstIndex);
  for (const branch of ['main', 'linked', 'same']) setBranch(branch, first);
  setBranch('free', second);

  mkdirSync(join(root, 'linked'));
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(admin, 'gitdir'), `${join(root, 'linked', '.git')}\n`);
  writeFileSync(join(admin, 'commondir'), '../..\n');
  writeFileSync(join(admin, 'HEAD'), 'ref: refs/heads/linked\n');
  writeFileSync(join(admin, 'index'), firstIndex);
  writeFileSync(join(root, 'linked', '.git'), `gitdir: ${admin}\n`);
  writeFileSync(join(root, 'linked', 'tracked.txt'), 'first\n');

  const head = (name: WorktreeName): string => readFileSync(join(gitDir(name), 'HEAD'), 'utf8').trim();
  const text = (name: WorktreeName): string => readFileSync(join(root, name, 'tracked.txt'), 'utf8');
  const stored = (name: WorktreeName) => ({
    head: head(name),
    text: text(name),
    files: readdirSync(join(root, name)).sort(),
    index: readFileSync(join(gitDir(name), 'index')),
    metadata: readdirSync(gitDir(name)).sort(),
    branches: readdirSync(join(common, 'refs', 'heads')).sort(),
  });
  const run = (name: WorktreeName, args: readonly string[]): string | undefined =>
    tryExecGitSyncInProcess(join(root, name), args, env);
  return { first, second, gitDir, head, text, stored, run };
}

test('branch changes leave index locks and operation markers to Git whatever their capitalization', (t) => {
  const { second, gitDir, head, text, stored, run } = createWorktrees(t, 'sha1');
  for (const mover of ['repo', 'linked'] as const) {
    const before = stored(mover);
    for (const name of ['INDEX.LOCK', 'Index.lock', 'merge_head', 'Rebase-Merge']) {
      const marker = join(gitDir(mover), name);
      writeFileSync(marker, `${second}\n`);
      for (const args of [
        ['switch', '-q', 'same'],
        ['checkout', '-q', '--detach', 'free'],
        ['switch', '-q', '-c', `topic-${mover}`],
      ]) {
        assert.equal(run(mover, args), undefined, `${mover} with ${name}: ${args.join(' ')}`);
      }
      assert.equal(readFileSync(marker, 'utf8'), `${second}\n`, `${mover} keeps ${name}`);
      rmSync(marker);
      assert.deepEqual(stored(mover), before, `${mover} with ${name}`);
    }
    assert.equal(run(mover, ['checkout', '-q', '--detach', 'free']), '', `${mover} without markers`);
    assert.equal(head(mover), second);
    assert.equal(text(mover), 'second\n');
  }
});

for (const format of ['sha1', 'sha256'] as const) {
  test(`${format} branch changes leave an interrupted operation to Git and resume in process once it ends`, (t) => {
    const { first, second, gitDir, head, text, stored, run } = createWorktrees(t, format);
    const movers = format === 'sha1' ? ['repo', 'linked'] as const : ['linked'] as const;
    const states = format === 'sha1' ? pausedStates : pausedStates.filter(({ name }) => name === 'sequencer');

    for (const mover of movers) {
      const steps = [
        { args: ['switch', '-q', 'free'], head: 'ref: refs/heads/free', text: 'second\n' },
        { args: ['checkout', '-q', '--detach', 'same'], head: first, text: 'first\n' },
        { args: ['switch', '-q', '-c', `topic-${mover}`, 'free'], head: `ref: refs/heads/topic-${mover}`, text: 'second\n' },
        { args: ['checkout', '-q', '-b', `new-${mover}`], head: `ref: refs/heads/new-${mover}`, text: 'second\n' },
      ];
      const before = stored(mover);
      for (const { name, file } of states) {
        const marker = join(gitDir(mover), file);
        mkdirSync(dirname(marker), { recursive: true });
        writeFileSync(marker, `${second}\n`);
        for (const { args } of steps) {
          assert.equal(run(mover, args), undefined, `${mover} with ${name}: ${args.join(' ')}`);
        }
        assert.equal(readFileSync(marker, 'utf8'), `${second}\n`, `${mover} keeps ${name}`);
        rmSync(join(gitDir(mover), name), { recursive: true });
        assert.deepEqual(stored(mover), before, `${mover} with ${name}`);
      }

      const otherMerge = join(gitDir(mover === 'repo' ? 'linked' : 'repo'), 'MERGE_HEAD');
      writeFileSync(otherMerge, `${second}\n`);
      writeFileSync(join(gitDir(mover), 'ORIG_HEAD'), `${second}\n`);
      writeFileSync(join(gitDir(mover), 'unrelated.lock'), '');
      for (const step of steps) {
        const label = `${mover} after resolving: ${step.args.join(' ')}`;
        assert.equal(run(mover, step.args), '', label);
        assert.equal(head(mover), step.head, label);
        assert.equal(text(mover), step.text, label);
      }
      rmSync(otherMerge);
    }

    writeFileSync(join(gitDir('linked'), 'BISECT_LOG'), '');
    assert.equal(run('linked', ['checkout', '-q', '--detach', 'same']), '', 'checkout during a bisect');
    assert.equal(head('linked'), first);
    assert.equal(text('linked'), 'first\n');
  });
}
