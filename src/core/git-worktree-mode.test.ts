import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { clearSyncTurnGitCache } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';

type Files = Readonly<Record<string, readonly ['100644' | '100755', string]>>;

const posix = process.platform !== 'win32';
const baseFiles: Files = { 'gain.txt': ['100644', 'gain\n'], 'lose.txt': ['100755', 'lose\n'] };
const targets = {
  gainMode: { ...baseFiles, 'gain.txt': ['100755', 'gain\n'] },
  gainEdit: { ...baseFiles, 'gain.txt': ['100755', 'gain edited\n'] },
  loseMode: { ...baseFiles, 'lose.txt': ['100644', 'lose\n'] },
  loseEdit: { ...baseFiles, 'lose.txt': ['100644', 'lose edited\n'] },
  keep: { 'gain.txt': ['100644', 'gain edited\n'], 'lose.txt': ['100755', 'lose edited\n'] },
} satisfies Record<string, Files>;

const merge = ['merge', '-q', '--no-edit'];
const cherryPick = ['cherry-pick'];
const rebase = ['rebase', '-q'];
const reset = ['reset', '-q', '--hard'];

function makeFixture(t: TestContext, branches: readonly (keyof typeof targets)[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-worktree-mode-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
  assert.equal(git('init', '-q', '-b', 'topic', '--object-format=sha1'), '');

  const objects = join(repo, '.git', 'objects');
  const store = (type: string, body: Buffer): string => {
    const payload = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
    const oid = createHash('sha1').update(payload).digest('hex');
    mkdirSync(join(objects, oid.slice(0, 2)), { recursive: true });
    writeFileSync(join(objects, oid.slice(0, 2), oid.slice(2)), deflateSync(payload));
    return oid;
  };
  const commit = (message: string, files: Files, parent?: string): string => {
    const tree = store('tree', Buffer.concat(Object.entries(files).map(([name, [mode, text]]) => Buffer.concat([
      Buffer.from(`${mode} ${name}\0`),
      Buffer.from(store('blob', Buffer.from(text)), 'hex'),
    ]))));
    const parentLine = parent === undefined ? '' : `parent ${parent}\n`;
    const person = 'test <test@example.invalid> 1700000000 +0000';
    return store('commit', Buffer.from(`tree ${tree}\n${parentLine}author ${person}\ncommitter ${person}\n\n${message}\n`));
  };
  const setBranch = (name: string, sha: string): void => writeFileSync(join(repo, '.git', 'refs', 'heads', name), `${sha}\n`);
  const base = commit('base', baseFiles);
  const topic = commit('topic', { ...baseFiles, 'topic.txt': ['100644', 'topic\n'] }, base);
  setBranch('topic', topic);
  for (const name of branches) setBranch(name, commit(name, targets[name], base));
  clearSyncTurnGitCache();
  assert.equal(git(...reset, topic), '');

  const state = () => ({
    files: readdirSync(repo).filter((name) => name !== '.git').sort().map((name) => {
      const full = join(repo, name);
      return { name, mode: lstatSync(full).mode, text: readFileSync(full, 'utf8') };
    }),
    index: readFileSync(join(repo, '.git', 'index'), 'base64'),
    head: readFileSync(join(repo, '.git', 'HEAD'), 'utf8'),
    topic: readFileSync(join(repo, '.git', 'refs', 'heads', 'topic'), 'utf8'),
    objects: readdirSync(objects, { recursive: true }).map(String).sort(),
  });
  const assertFiles = (files: Files, label: string): void => {
    const index = readFileSync(join(repo, '.git', 'index'));
    for (const [name, [mode, text]] of Object.entries(files)) {
      const full = join(repo, name);
      assert.equal(readFileSync(full, 'utf8'), text, `${label} ${name}`);
      const modeOffset = index.indexOf(`${name}\0`) - 38;
      assert.equal(index.readUInt32BE(modeOffset).toString(8), mode, `${label} ${name}`);
      if (posix) assert.equal((lstatSync(full).mode & 0o100) !== 0, mode === '100755', `${label} ${name}`);
    }
  };
  const assertSuccess = (command: readonly string[], branch: string, result: string | undefined, label: string): void => {
    if (command !== cherryPick) {
      assert.equal(result, '', label);
      return;
    }
    const [, id = '', subject] = /^\[.+ ([0-9a-f]{7,40})\] (.+)\n/.exec(result ?? '') ?? [];
    assert.equal(subject, branch, label);
    const tip = readFileSync(join(repo, '.git', 'refs', 'heads', 'topic'), 'utf8').trim();
    assert.notEqual(tip, topic, label);
    assert.equal(tip.slice(0, id.length), id, label);
    assert.equal(readFileSync(join(repo, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/topic\n', label);
  };
  return { repo, git, base, topic, state, assertFiles, assertSuccess };
}

test('tree updates that flip an executable bit go to native Git unchanged where the disk stores that bit', (t) => {
  const { git, topic, state, assertFiles, assertSuccess } = makeFixture(t, ['gainMode', 'gainEdit', 'loseMode', 'loseEdit']);
  const before = state();
  const cases = [
    [merge, 'gainMode'], [merge, 'loseEdit'],
    [cherryPick, 'loseMode'], [cherryPick, 'gainEdit'],
    [rebase, 'gainMode'], [rebase, 'loseEdit'],
    [reset, 'gainEdit'],
  ] as const;
  for (const [command, branch] of cases) {
    const label = `${command[0]} ${branch}`;
    const result = git(...command, branch);
    if (posix) assert.equal(result, undefined, label);
    else assertSuccess(command, branch, result, label);
    if (result === undefined) {
      assert.deepEqual(state(), before, label);
    } else {
      assertFiles(targets[branch], label);
      assert.equal(git(...reset, topic), '', label);
    }
  }
});

test('tree updates that keep every executable bit still finish in process', (t) => {
  const { repo, git, topic, assertFiles, assertSuccess } = makeFixture(t, ['keep']);
  for (const command of [merge, cherryPick, rebase]) {
    const label = `${command[0]} keep`;
    assertSuccess(command, 'keep', git(...command, 'keep'), label);
    assertFiles(targets.keep, label);
    assert.equal(readFileSync(join(repo, 'topic.txt'), 'utf8'), 'topic\n', label);
    assert.equal(git(...reset, topic), '', label);
    assertFiles(baseFiles, `${label} then reset`);
  }
});

test('switch and fast-forward still apply executable bit changes in process', (t) => {
  const { git, base, assertFiles } = makeFixture(t, ['gainMode', 'loseEdit']);
  assert.equal(git('switch', '-q', '--detach', base), '');
  assert.equal(git('merge', '--ff-only', '-q', 'gainMode'), '');
  assertFiles(targets.gainMode, 'fast-forward');
  assert.equal(git('switch', '-q', '--detach', 'loseEdit'), '');
  assertFiles(targets.loseEdit, 'switch');
});

test('reset leaves a locally flipped executable bit for native Git to restore', (t) => {
  const { repo, git, topic, state, assertFiles } = makeFixture(t, []);
  const local = join(repo, 'gain.txt');
  writeFileSync(local, 'local\n');
  chmodSync(local, 0o755);
  const before = state();
  const result = git(...reset, topic);
  assert.equal(result, posix ? undefined : '');
  if (result === undefined) assert.deepEqual(state(), before);
  else assertFiles(baseFiles, 'reset');
});
