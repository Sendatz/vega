import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { resolveTaskBaseBranch } from './landing-guard.js';

const remoteHead = 'refs/remotes/origin/HEAD';
const notOneBranch = /does not name one existing remote branch/;
const commitBody = `tree ${'0'.repeat(40)}\n\nbase\n`;
const commitObject = Buffer.from(`commit ${commitBody.length}\0${commitBody}`);
const commitSha = createHash('sha1').update(commitObject).digest('hex');

function repository(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-landing-base-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const contents: Readonly<Record<string, string | Buffer>> = {
    HEAD: 'ref: refs/heads/main\n',
    config: '[core]\n\trepositoryformatversion = 0\n',
    [`objects/${commitSha.slice(0, 2)}/${commitSha.slice(2)}`]: deflateSync(commitObject),
    ...files,
  };
  for (const [name, content] of Object.entries(contents)) {
    const path = join(root, '.git', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return root;
}

function packedRepository(t: TestContext, target: string): string {
  return repository(t, {
    'packed-refs': `# pack-refs with: peeled fully-peeled sorted\n${commitSha} refs/remotes/origin/main\n`,
    [remoteHead]: `ref: ${target}\n`,
  });
}

function fakeGit(
  listed: readonly (readonly [name: string, symref: string])[],
  heads: Readonly<Record<string, string>> = {},
) {
  const calls: (readonly string[])[] = [];
  const read = async (args: readonly string[]): Promise<string> => {
    calls.push(args);
    const ref = args.at(-1) ?? '';
    if (args[0] === 'symbolic-ref' && args.includes('--no-recurse')) return `${heads[ref] ?? ''}\n`;
    if (args[0] !== 'for-each-ref') throw new Error(`unexpected query: git ${args.join(' ')}`);
    return listed
      .filter(([name]) => name === ref || name.startsWith(`${ref}/`))
      .map(([name, symref]) => `${name}\t${symref}\tcommit\t\n`)
      .join('');
  };
  return { read, calls };
}

test('a packed remote default accepts only a direct branch with the exact name', async (t) => {
  for (const branch of ['main', 'release@2', 'release/2.x', 'v1.0-3-gabc1234']) {
    const target = `refs/remotes/origin/${branch}`;
    const git = fakeGit([[target, '']]);
    assert.equal(await resolveTaskBaseBranch(packedRepository(t, target), remoteHead, git.read), branch);
    assert.deepEqual(git.calls.map((args) => [args[0], args.at(-1)]), [['for-each-ref', target]]);
  }
});

test('a packed remote default rejects a symbolic alias whatever its name contains', async (t) => {
  for (const alias of ['alias', 'release@next']) {
    const target = `refs/remotes/origin/${alias}`;
    const git = fakeGit([[target, 'refs/remotes/origin/release/2.x']]);
    await assert.rejects(resolveTaskBaseBranch(packedRepository(t, target), remoteHead, git.read), notOneBranch);
  }
});

test('a packed remote default rejects a missing branch without expanding it as a revision', async (t) => {
  const git = fakeGit([['refs/remotes/origin/release/2.x', '']]);
  for (const branch of ['v1.0-3-gabc1234', 'release', 'gone@1']) {
    const root = packedRepository(t, `refs/remotes/origin/${branch}`);
    await assert.rejects(resolveTaskBaseBranch(root, remoteHead, git.read), notOneBranch, branch);
  }
  assert.deepEqual(git.calls.map((args) => args[0]), ['for-each-ref', 'for-each-ref', 'for-each-ref']);
});

test('conclusive loose refs settle the remote default without a Git query', async (t) => {
  const git = fakeGit([]);
  const looseRepository = (target: string) => repository(t, {
    'refs/remotes/origin/main': `${commitSha}\n`,
    'refs/remotes/origin/alias': 'ref: refs/remotes/origin/main\n',
    [remoteHead]: `ref: ${target}\n`,
  });
  const direct = looseRepository('refs/remotes/origin/main');
  assert.equal(await resolveTaskBaseBranch(direct, remoteHead, git.read), 'main');
  assert.equal(await resolveTaskBaseBranch(direct, 'origin/HEAD', git.read), 'main');
  for (const branch of ['alias', 'gone', 'v1.0-3-gabc1234', 'main~0', 'main@{0}']) {
    const root = looseRepository(`refs/remotes/origin/${branch}`);
    await assert.rejects(resolveTaskBaseBranch(root, remoteHead, git.read), notOneBranch, branch);
  }
  assert.deepEqual(git.calls, []);
});

test('a remote default outside the fast path is read one link at a time', async (t) => {
  const root = repository(t, {});
  const prefix = 'refs/remotes/up@stream/';
  const listed = [[`${prefix}main`, ''], [`${prefix}alias`, `${prefix}main`]] as const;
  const direct = fakeGit(listed, { [`${prefix}HEAD`]: `${prefix}main` });
  assert.equal(await resolveTaskBaseBranch(root, `${prefix}HEAD`, direct.read), 'main');
  assert.deepEqual(direct.calls[0], ['symbolic-ref', '--quiet', '--no-recurse', `${prefix}HEAD`]);
  const chained = fakeGit(listed, { [`${prefix}HEAD`]: `${prefix}alias` });
  await assert.rejects(resolveTaskBaseBranch(root, `${prefix}HEAD`, chained.read), notOneBranch);
});

test('packed origin/HEAD rejects a competing ref and an unreadable ref listing', async (t) => {
  const main = 'refs/remotes/origin/main';
  const root = packedRepository(t, main);
  assert.equal(await resolveTaskBaseBranch(root, 'origin/HEAD', fakeGit([[main, '']]).read), 'main');
  for (const competitor of ['refs/heads/origin/HEAD', 'refs/tags/origin/HEAD']) {
    const git = fakeGit([[main, ''], [competitor, '']]);
    await assert.rejects(resolveTaskBaseBranch(root, 'origin/HEAD', git.read), /origin\/HEAD is ambiguous/);
  }
  const failure = new Error('refs are unreadable');
  await assert.rejects(resolveTaskBaseBranch(root, 'origin/HEAD', async () => { throw failure; }), failure);
});
