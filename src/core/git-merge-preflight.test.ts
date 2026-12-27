import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { clearSyncTurnGitCache, tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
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

test('rebase stores nothing when a tree between two replayed commits passes 128 directories', (t) => {
  const { repo, git, read, topic, objectPath, parentOf, state } = makeFixture(t);
  const store = (type: string, body: Buffer): string => {
    const payload = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
    const oid = createHash('sha1').update(payload).digest('hex');
    mkdirSync(dirname(objectPath(oid)), { recursive: true });
    writeFileSync(objectPath(oid), deflateSync(payload));
    return oid;
  };
  const entry = (label: string, oid: string): Buffer => Buffer.concat([Buffer.from(`${label}\0`), Buffer.from(oid, 'hex')]);
  const commitTree = (tree: string, parent: string): string => store('commit', Buffer.from(
    `tree ${tree}\nparent ${parent}\nauthor test <test@example.invalid> 1 +0000\ncommitter test <test@example.invalid> 1 +0000\n\nstep\n`,
  ));
  const setBranch = (name: string, sha: string): void => writeFileSync(join(repo, '.git', 'refs', 'heads', name), `${sha}\n`);

  const topicTree = /tree ([0-9a-f]{40})\n/.exec(inflateSync(readFileSync(objectPath(topic))).toString('utf8'))?.[1];
  assert.ok(topicTree !== undefined);
  const rawTree = inflateSync(readFileSync(objectPath(topicTree)));
  const topicEntries = rawTree.subarray(rawTree.indexOf(0) + 1);
  const withDirectory = (name: string, oid: string): string => store('tree', Buffer.concat([topicEntries, entry(`40000 ${name}`, oid)]));

  let dirs63 = store('tree', entry('100644 f', createHash('sha1').update(blobPayload(localText)).digest('hex')));
  for (let depth = 0; depth < 5; depth++) {
    dirs63 = store('tree', Buffer.concat([entry('40000 a', dirs63), entry('40000 b', dirs63)]));
  }
  const dirs64 = store('tree', entry('40000 a', dirs63));
  const upstream = commitTree(withDirectory('upstream', dirs63), topic);
  setBranch('main', upstream);

  for (const [total, localDirs] of [[129, dirs64], [128, dirs63]] as const) {
    const added = commitTree(withDirectory('wide', localDirs), topic);
    setBranch('topic', commitTree(topicTree, added));
    clearSyncTurnGitCache();
    const before = state();
    const result = git('rebase', '-q', 'main');
    if (total > 128) {
      assert.equal(result, undefined);
      assert.deepEqual(state(), before);
    } else {
      assert.equal(result, '');
      assert.equal(parentOf(parentOf(read('.git/refs/heads/topic').trim())), upstream);
      assert.equal(read('upstream/a/a/a/a/a/f'), localText);
    }
  }
});
