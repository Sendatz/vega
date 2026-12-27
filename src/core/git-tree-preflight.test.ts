import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { clearSyncTurnGitCache, tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

const lateText = 'late\n';
const latePayload = Buffer.from(`blob ${lateText.length}\0${lateText}`);
const compactObject = deflateSync(latePayload);
const emptyStoredBlock = Buffer.from([0, 0, 0, 255, 255]);
const oversizedObject = Buffer.concat([
  compactObject.subarray(0, 2),
  Buffer.alloc(262_145, emptyStoredBlock),
  compactObject.subarray(2),
]);

const commands: Readonly<Record<string, readonly string[]>> = {
  merge: ['merge', '-q', '--no-edit', 'main'],
  cherryPick: ['cherry-pick', '-q', 'main'],
  rebase: ['rebase', '-q', 'main'],
  reset: ['reset', '-q', '--hard', 'main'],
};

function makeFixture(t: TestContext, format: 'sha1' | 'sha256' = 'sha1') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-tree-preflight-')));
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
  const commit = (message: string): string => {
    const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message }));
    assert.ok(sha !== undefined);
    return sha;
  };
  assert.equal(git('init', '-q', '-b', 'main', `--object-format=${format}`), '');
  writeFileSync(join(repo, 'changed.txt'), 'before\n');
  writeFileSync(join(repo, 'old.txt'), 'old\n');
  const base = commit('base');
  writeFileSync(join(repo, 'changed.txt'), 'after\n');
  rmSync(join(repo, 'old.txt'));
  mkdirSync(join(repo, 'nested'));
  writeFileSync(join(repo, 'nested', 'late.txt'), lateText);
  commit('main');
  assert.equal(git('checkout', '-q', '-b', 'topic', base), '');
  writeFileSync(join(repo, 'topic.txt'), 'topic\n');
  const topic = commit('topic');

  const oid = createHash(format).update(latePayload).digest('hex');
  const latePath = join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
  const storeLate = (bytes: Buffer | undefined): void => {
    rmSync(latePath, { force: true });
    if (bytes !== undefined) writeFileSync(latePath, bytes);
    clearSyncTurnGitCache();
  };
  const state = () => ({
    files: readdirSync(repo).filter((name) => name !== '.git').sort().map((name) => {
      const full = join(repo, name);
      const st = lstatSync(full);
      return { name, mode: st.mode, text: st.isFile() ? readFileSync(full, 'utf8') : null };
    }),
    git: ['index', 'HEAD', 'refs/heads/main', 'refs/heads/topic'].map((name) => readFileSync(join(repo, '.git', name), 'base64')),
  });
  return { repo, git, base, topic, storeLate, state };
}

test('tree updates change nothing before an oversized blob goes to native Git, then succeed once it fits', (t) => {
  const { repo, git, topic, storeLate, state } = makeFixture(t);
  assert.ok(oversizedObject.length > 262_144);
  assert.deepEqual(inflateSync(oversizedObject), latePayload);
  const before = state();
  storeLate(oversizedObject);
  for (const [name, args] of Object.entries(commands)) {
    assert.equal(git(...args), undefined, name);
    assert.deepEqual(state(), before, name);
  }

  storeLate(compactObject);
  for (const [name, args] of Object.entries(commands)) {
    assert.notEqual(git(...args), undefined, name);
    assert.equal(readFileSync(join(repo, 'changed.txt'), 'utf8'), 'after\n', name);
    assert.equal(readFileSync(join(repo, 'nested', 'late.txt'), 'utf8'), lateText, name);
    assert.equal(existsSync(join(repo, 'old.txt')), false, name);
    assert.equal(existsSync(join(repo, 'topic.txt')), name !== 'reset', name);
    assert.equal(git('reset', '-q', '--hard', topic), '', name);
    assert.deepEqual(state().files, before.files, name);
  }
});

test('missing and unreadable blobs stop a reset or fast-forward before any change', (t) => {
  const { git, base, storeLate, state } = makeFixture(t);
  const damaged = [undefined, Buffer.from('broken')];
  const onTopic = state();
  for (const bytes of damaged) {
    storeLate(bytes);
    assert.equal(git('reset', '-q', '--hard', 'main'), undefined);
    assert.deepEqual(state(), onTopic);
  }
  assert.equal(git('checkout', '-q', '--detach', base), '');
  const onBase = state();
  for (const bytes of damaged) {
    storeLate(bytes);
    assert.equal(git('merge', '-q', '--no-edit', 'main'), undefined);
    assert.deepEqual(state(), onBase);
  }
});

test('a SHA-256 branch switch changes nothing when a blob is missing', (t) => {
  const { repo, git, storeLate, state } = makeFixture(t, 'sha256');
  const before = state();
  storeLate(undefined);
  assert.equal(git('switch', '-q', 'main'), undefined);
  assert.deepEqual(state(), before);
  storeLate(compactObject);
  assert.equal(git('switch', '-q', 'main'), '');
  assert.equal(readFileSync(join(repo, 'nested', 'late.txt'), 'utf8'), lateText);
  assert.equal(existsSync(join(repo, 'topic.txt')), false);
});
