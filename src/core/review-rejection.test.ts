import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RejectedChange } from '../types.js';
import { tryCommitAllLooseSync, tryReadLooseCommitTree } from './git.js';
import { isRejectedChange, matchesRejectedChange } from './review-rejection.js';
import { withAmbientEnv } from './signing-env.js';
import { computeDeltaFingerprint } from './verdict-ledger.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
};

const head = 'a'.repeat(40);
const otherHead = 'b'.repeat(40);
const tree = 'c'.repeat(40);
const otherTree = 'd'.repeat(40);
const fingerprint = `v2:${'1'.repeat(64)}`;
const otherFingerprint = `v2:${'2'.repeat(64)}`;
const candidate: RejectedChange = { headSha: head, treeSha: tree, deltaFingerprint: fingerprint };

type Prior = Parameters<typeof matchesRejectedChange>[1];
const asRejectedChange = (value: unknown): RejectedChange => value as RejectedChange;
const asPrior = (value: unknown): Prior => value as Prior;

test('accepts SHA-1 and SHA-256 length change identities and the empty delta sentinel', () => {
  assert.equal(isRejectedChange(candidate), true);
  assert.equal(isRejectedChange({ ...candidate, deltaFingerprint: 'empty' }), true);
  assert.equal(isRejectedChange({
    headSha: 'a'.repeat(64),
    treeSha: 'b'.repeat(64),
    deltaFingerprint: `v2:${'f'.repeat(64)}`,
  }), true);
  assert.equal(isRejectedChange(Object.freeze({ ...candidate })), true);
});

test('rejects missing, malformed, mistyped, and wrong-shaped candidates', () => {
  const arrayWithKeys: unknown = Object.assign([], candidate);
  const invalid: readonly unknown[] = [
    undefined,
    null,
    [],
    arrayWithKeys,
    'head',
    0,
    {},
    { headSha: head, treeSha: tree },
    { ...candidate, patchId: fingerprint },
    { ...candidate, notes: 'reviewer text' },
    { ...candidate, headSha: head.slice(0, -1) },
    { ...candidate, headSha: `${head}a` },
    { ...candidate, headSha: 'A'.repeat(40) },
    { ...candidate, headSha: ' '.repeat(40) },
    { ...candidate, headSha: `${'a'.repeat(39)}\0` },
    { ...candidate, headSha: '0'.repeat(40) },
    { ...candidate, headSha: 7 },
    { ...candidate, treeSha: tree.slice(0, -1) },
    { ...candidate, treeSha: 'e'.repeat(64) },
    { ...candidate, treeSha: 'C'.repeat(40) },
    { ...candidate, treeSha: `${'c'.repeat(39)}\0` },
    { ...candidate, treeSha: '0'.repeat(40) },
    { ...candidate, treeSha: null },
    { ...candidate, deltaFingerprint: '' },
    { ...candidate, deltaFingerprint: 'EMPTY' },
    { ...candidate, deltaFingerprint: ' empty' },
    { ...candidate, deltaFingerprint: 'empty ' },
    { ...candidate, deltaFingerprint: ' ' },
    { ...candidate, deltaFingerprint: 'v2:' },
    { ...candidate, deltaFingerprint: `v2:${'1'.repeat(63)}` },
    { ...candidate, deltaFingerprint: `v2:${'1'.repeat(65)}` },
    { ...candidate, deltaFingerprint: `v2:${'A'.repeat(64)}` },
    { ...candidate, deltaFingerprint: `v2:${'1'.repeat(63)}\0` },
    { ...candidate, deltaFingerprint: ` ${fingerprint}` },
    { ...candidate, deltaFingerprint: 0 },
  ];
  for (const value of invalid) assert.equal(isRejectedChange(value), false, JSON.stringify(value));
});

test('requires own data properties and never executes accessors or reads inherited values', () => {
  let inheritedReads = 0;
  const prototype = Object.create(null) as object;
  for (const [key, value] of Object.entries({ headSha: head, treeSha: tree, deltaFingerprint: fingerprint })) {
    Object.defineProperty(prototype, key, {
      get: () => {
        inheritedReads += 1;
        return value;
      },
    });
  }
  const inheritedOnly: unknown = Object.create(prototype);
  assert.equal(isRejectedChange(inheritedOnly), false);

  const partlyInherited = Object.create(prototype) as object;
  Object.defineProperty(partlyInherited, 'headSha', { enumerable: true, value: head });
  assert.equal(isRejectedChange(partlyInherited), false);
  assert.equal(inheritedReads, 0);

  let ownReads = 0;
  const ownAccessor = Object.create(null) as object;
  Object.defineProperty(ownAccessor, 'headSha', {
    enumerable: true,
    get: () => {
      ownReads += 1;
      return head;
    },
  });
  Object.defineProperty(ownAccessor, 'treeSha', { enumerable: true, value: tree });
  Object.defineProperty(ownAccessor, 'deltaFingerprint', { enumerable: true, value: fingerprint });
  assert.equal(isRejectedChange(ownAccessor), false);
  assert.equal(ownReads, 0);
});

test('matches identical head, tree, or nonempty delta fingerprint independently', () => {
  assert.equal(matchesRejectedChange(candidate, { headSha: head }), true);
  assert.equal(matchesRejectedChange(candidate, { headSha: otherHead, treeSha: tree }), true);
  assert.equal(matchesRejectedChange(candidate, { headSha: otherHead, treeSha: otherTree, deltaFingerprint: fingerprint }), true);

  assert.equal(matchesRejectedChange(candidate, { headSha: otherHead, treeSha: otherTree, deltaFingerprint: otherFingerprint }), false);
  assert.equal(matchesRejectedChange(candidate, { headSha: `${'a'.repeat(39)}b`, treeSha: otherTree, deltaFingerprint: otherFingerprint }), false);
  assert.equal(matchesRejectedChange(candidate, { headSha: otherHead, treeSha: `${'c'.repeat(39)}d`, deltaFingerprint: otherFingerprint }), false);
  assert.equal(matchesRejectedChange(candidate, { headSha: otherHead, treeSha: otherTree, deltaFingerprint: `v2:${'1'.repeat(63)}2` }), false);
});

test('matches an amended commit through tree and an unrelated-base equivalent delta through fingerprint', () => {
  const amendedHead = 'e'.repeat(40);
  assert.equal(matchesRejectedChange(candidate, { headSha: amendedHead, treeSha: tree, deltaFingerprint: otherFingerprint }), true);
  assert.equal(matchesRejectedChange(candidate, { headSha: amendedHead, treeSha: 'f'.repeat(40), deltaFingerprint: fingerprint }), true);
});

test('does not equate distinct bytes, whitespace, or malformed legacy optional fields', () => {
  for (const prior of [
    { headSha: otherHead, treeSha: `${tree} `, deltaFingerprint: otherFingerprint },
    { headSha: otherHead, treeSha: tree.toUpperCase(), deltaFingerprint: otherFingerprint },
    { headSha: otherHead, treeSha: otherTree, deltaFingerprint: `${fingerprint} ` },
    { headSha: otherHead, treeSha: otherTree, deltaFingerprint: fingerprint.toUpperCase() },
    { headSha: otherHead, treeSha: otherTree, deltaFingerprint: `v2:${'1'.repeat(63)}\n` },
    asPrior({ headSha: otherHead, treeSha: 0, deltaFingerprint: otherFingerprint }),
    asPrior({ headSha: otherHead, treeSha: otherTree, deltaFingerprint: null }),
  ]) assert.equal(matchesRejectedChange(candidate, prior), false);
});

test('accepts the real empty delta produced for an unchanged commit without matching by sentinel alone', async (t) => {
  const cache = join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'svega');
  await mkdir(cache, { recursive: true });
  const directory = await realpath(await mkdtemp(join(cache, 'review-rejection-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repo = join(directory, 'repo');
  const dotGit = join(repo, '.git');
  for (const sub of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags']) {
    mkdirSync(join(dotGit, sub), { recursive: true });
  }
  writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
  const darwinLines = process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : '';
  writeFileSync(
    join(dotGit, 'config'),
    `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n${darwinLines}[user]\n\tname = Review Rejection Test\n\temail = review-rejection@example.test\n`,
  );
  writeFileSync(join(repo, 'file.txt'), 'content\n');
  const headSha = withAmbientEnv(isolatedGitEnv, () => tryCommitAllLooseSync(repo, { message: 'base' }));
  assert.ok(headSha !== undefined);
  const treeSha = await withAmbientEnv(isolatedGitEnv, () => tryReadLooseCommitTree(repo, headSha));
  assert.ok(treeSha !== undefined);
  const firstDelta = await withAmbientEnv(isolatedGitEnv, () => computeDeltaFingerprint(repo, headSha, headSha));
  const secondDelta = await withAmbientEnv(isolatedGitEnv, () => computeDeltaFingerprint(repo, headSha, headSha));
  assert.equal(firstDelta, 'empty');
  assert.equal(firstDelta.length, 5);
  assert.equal(secondDelta, firstDelta);

  const produced: RejectedChange = { headSha, treeSha, deltaFingerprint: firstDelta };
  assert.equal(isRejectedChange(produced), true);
  const unmatchedHead = headSha.startsWith('b') ? 'a'.repeat(headSha.length) : 'b'.repeat(headSha.length);
  const unmatchedTree = treeSha.startsWith('c') ? 'd'.repeat(treeSha.length) : 'c'.repeat(treeSha.length);
  assert.equal(matchesRejectedChange(produced, {
    headSha: unmatchedHead,
    treeSha: unmatchedTree,
    deltaFingerprint: secondDelta,
  }), false);
  assert.equal(isRejectedChange({ ...produced, deltaFingerprint: '' }), false);
});

test('empty delta sentinels alone are never an identity', () => {
  const empty: RejectedChange = { ...candidate, deltaFingerprint: 'empty' };
  assert.equal(matchesRejectedChange(empty, { headSha: otherHead, treeSha: otherTree, deltaFingerprint: 'empty' }), false);
  assert.equal(matchesRejectedChange(empty, { headSha: head, treeSha: otherTree, deltaFingerprint: 'empty' }), true);
  assert.equal(matchesRejectedChange(empty, { headSha: otherHead, treeSha: tree, deltaFingerprint: 'empty' }), true);
});

test('legacy head-only comparisons work while reviewer text and command fields do not identify changes', () => {
  assert.equal(matchesRejectedChange(candidate, { headSha: head }), true);
  assert.equal(matchesRejectedChange(candidate, { headSha: otherHead }), false);
  const misleading = asPrior({
    headSha: otherHead,
    patchId: fingerprint,
    notes: `${head} ${tree}`,
    command: fingerprint,
    prRef: head,
    reviewer: tree,
  });
  assert.equal(matchesRejectedChange(candidate, misleading), false);
});

test('prior accessors and inherited values never execute or identify a change', () => {
  let reads = 0;
  const prototype = Object.create(null) as object;
  Object.defineProperty(prototype, 'treeSha', {
    get: () => {
      reads += 1;
      return tree;
    },
  });
  const inherited = asPrior(Object.assign(Object.create(prototype) as object, { headSha: otherHead }));
  assert.equal(matchesRejectedChange(candidate, inherited), false);

  const ownAccessor = Object.create(null) as object;
  Object.defineProperty(ownAccessor, 'headSha', { enumerable: true, value: otherHead });
  Object.defineProperty(ownAccessor, 'treeSha', {
    enumerable: true,
    get: () => {
      reads += 1;
      return tree;
    },
  });
  assert.equal(matchesRejectedChange(candidate, asPrior(ownAccessor)), false);
  assert.equal(reads, 0);
});

test('matching validates the current candidate at runtime', () => {
  assert.throws(
    () => matchesRejectedChange(asRejectedChange({ ...candidate, notes: 'reviewer text' }), { headSha: head }),
    TypeError,
  );
  assert.throws(
    () => matchesRejectedChange(asRejectedChange({ ...candidate, treeSha: '0'.repeat(40) }), { headSha: head }),
    TypeError,
  );
  assert.equal(matchesRejectedChange(candidate, { headSha: head }), true);
});
