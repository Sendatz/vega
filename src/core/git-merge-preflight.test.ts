import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { clearSyncTurnGitCache, tryCommitAllLooseSync, tryExecGitSyncInProcess } from './git.js';
import { withAmbientEnv } from './signing-env.js';

const commands: Readonly<Record<string, readonly string[]>> = {
  merge: ['merge', '-q', '--no-edit', 'main'],
  cherryPick: ['cherry-pick', '-q', 'main'],
  rebase: ['rebase', '-q', 'main'],
};
const incomingText = 'incoming\n';
const localText = 'local\n';
const baseNotes = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n';
const mergedNotes = 'ONE\ntwo\nTHREE\nfour\nfive\nsix\nSEVEN\n';

const blobPayload = (text: string): Buffer => Buffer.from(`blob ${Buffer.byteLength(text)}\0${text}`);

function oversizedBlob(text: string): Buffer {
  const compact = deflateSync(blobPayload(text));
  const emptyStoredBlock = Buffer.from([0, 0, 0, 255, 255]);
  return Buffer.concat([compact.subarray(0, 2), Buffer.alloc(262_145, emptyStoredBlock), compact.subarray(2)]);
}

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-merge-preflight-')));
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
  const read = (path: string): string => readFileSync(join(repo, path), 'utf8');
  const commit = (path: string, text: string): string => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
    const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: path }));
    assert.ok(sha !== undefined);
    return sha;
  };
  const objectPath = (oid: string): string => join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
  const parentOf = (sha: string): string => {
    const parent = /\nparent ([0-9a-f]{40})\n/.exec(inflateSync(readFileSync(objectPath(sha))).toString('utf8'))?.[1];
    assert.ok(parent !== undefined);
    return parent;
  };
  const storeBlob = (text: string, bytes: Buffer | undefined): void => {
    const path = objectPath(createHash('sha1').update(blobPayload(text)).digest('hex'));
    rmSync(path, { force: true });
    if (bytes !== undefined) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    }
    clearSyncTurnGitCache();
  };
  const checkout = () => ({
    notes: read('notes.txt'),
    git: ['index', 'HEAD', 'refs/heads/main', 'refs/heads/topic'].map((name) => readFileSync(join(repo, '.git', name), 'base64')),
  });
  const state = () => ({ ...checkout(), paths: readdirSync(repo, { recursive: true }).map(String).sort() });

  assert.equal(git('init', '-q', '-b', 'main'), '');
  const base = commit('notes.txt', baseNotes);
  mkdirSync(join(repo, 'incoming'));
  writeFileSync(join(repo, 'incoming', 'late.txt'), incomingText);
  const main = commit('notes.txt', baseNotes.replace('seven', 'SEVEN'));
  assert.equal(git('checkout', '-q', '-b', 'topic', base), '');
  commit('notes.txt', baseNotes.replace('one', 'ONE'));
  commit('notes.txt', baseNotes.replace('one', 'ONE').replace('three', 'THREE'));
  const topic = commit('local/own.txt', localText);
  return { repo, git, read, main, topic, objectPath, parentOf, storeBlob, checkout, state };
}

test('merges and replays store nothing before an oversized blob goes to native Git, then succeed once it fits', (t) => {
  const { git, read, main, topic, objectPath, parentOf, storeBlob, checkout, state } = makeFixture(t);
  for (const [text, restored] of [
    [incomingText, deflateSync(blobPayload(incomingText))],
    [localText, deflateSync(blobPayload(localText))],
    [mergedNotes, undefined],
  ] as const) {
    storeBlob(text, oversizedBlob(text));
    const before = state();
    for (const [name, args] of Object.entries(commands)) {
      assert.equal(git(...args), undefined, `${name} ${text}`);
      assert.deepEqual(state(), before, `${name} ${text}`);
    }
    storeBlob(text, restored);
  }

  storeBlob(incomingText, oversizedBlob(incomingText));
  const before = checkout();
  const tree = git('merge-tree', '--write-tree', 'topic', 'main');
  assert.match(tree ?? '', /^[0-9a-f]{40}\n$/);
  assert.equal(existsSync(objectPath((tree ?? '').trim())), true);
  assert.deepEqual(checkout(), before);
  storeBlob(incomingText, deflateSync(blobPayload(incomingText)));
  storeBlob(mergedNotes, undefined);

  for (const [name, args] of Object.entries(commands)) {
    assert.notEqual(git(...args), undefined, name);
    assert.equal(read('notes.txt'), mergedNotes, name);
    assert.equal(read('incoming/late.txt'), incomingText, name);
    assert.equal(read('local/own.txt'), localText, name);
    const tip = read('.git/refs/heads/topic').trim();
    if (name === 'rebase') assert.equal(parentOf(parentOf(parentOf(tip))), main);
    else assert.equal(parentOf(tip), topic, name);
    assert.equal(git('reset', '-q', '--hard', topic), '', name);
  }
});
