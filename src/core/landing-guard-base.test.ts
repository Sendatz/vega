import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { resolveTaskBaseBranch } from './landing-guard.js';

const remoteHead = 'refs/remotes/origin/HEAD';
const notOneBranch = /does not name one existing remote branch/;

function objectFile(type: string, body: string) {
  const object = Buffer.from(`${type} ${body.length}\0${body}`);
  const sha = createHash('sha1').update(object).digest('hex');
  return { sha, files: { [`objects/${sha.slice(0, 2)}/${sha.slice(2)}`]: deflateSync(object) } };
}

const commit = objectFile('commit', `tree ${'0'.repeat(40)}\n\nbase\n`);
const commitSha = commit.sha;

function repository(t: TestContext, files: Readonly<Record<string, string | Buffer>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-landing-base-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const contents: Readonly<Record<string, string | Buffer>> = {
    HEAD: 'ref: refs/heads/main\n',
    config: '[core]\n\trepositoryformatversion = 0\n',
    ...commit.files,
    ...files,
  };
  for (const [name, content] of Object.entries(contents)) {
    const path = join(root, '.git', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return root;
}

function linkedWorktree(root: string): string {
  const path = join(root, 'linked');
  mkdirSync(path);
  writeFileSync(join(path, '.git'), `gitdir: ${join(root, '.git', 'worktrees', 'linked')}\n`);
  return path;
}

function packedRepository(t: TestContext, target: string): string {
  return repository(t, {
    'packed-refs': `# pack-refs with: peeled fully-peeled sorted\n${commitSha} refs/remotes/origin/main\n`,
    [remoteHead]: `ref: ${target}\n`,
  });
}

function fakeGit(
  listed: readonly (readonly [name: string, symref: string, type?: string])[],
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
      .map(([name, symref, type = 'commit']) => `${name}\t${symref}\t${type}\n`)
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

test('a loose remote default needs the exact spelling at every level in main and linked worktrees', async (t) => {
  const git = fakeGit([]);
  for (const branch of ['release/2.x', 'Release/2.x', 'release/2.X']) {
    const root = repository(t, {
      'refs/remotes/origin/release/2.x': `${commitSha}\n`,
      [remoteHead]: `ref: refs/remotes/origin/${branch}\n`,
      'worktrees/linked/HEAD': 'ref: refs/heads/topic\n',
      'worktrees/linked/commondir': '../..\n',
    });
    for (const worktree of [root, linkedWorktree(root)]) {
      for (const baseRef of [remoteHead, 'origin/HEAD']) {
        const resolved = resolveTaskBaseBranch(worktree, baseRef, git.read);
        if (branch === 'release/2.x') assert.equal(await resolved, branch);
        else await assert.rejects(resolved, notOneBranch, branch);
      }
    }
  }
  assert.deepEqual(git.calls, []);
});

test('case-distinct loose branches resolve only under the names the filesystem keeps', async (t) => {
  const git = fakeGit([]);
  for (const name of ['release', 'Release']) {
    const root = repository(t, {
      'refs/remotes/origin/release/2.x': `${commitSha}\n`,
      'refs/remotes/origin/Release/2.x': `${commitSha}\n`,
      [remoteHead]: `ref: refs/remotes/origin/${name}/2.x\n`,
    });
    const kept = readdirSync(join(root, '.git', 'refs', 'remotes', 'origin')).includes(name);
    const resolved = resolveTaskBaseBranch(root, remoteHead, git.read);
    if (kept) assert.equal(await resolved, `${name}/2.x`);
    else await assert.rejects(resolved, notOneBranch);
  }
  assert.deepEqual(git.calls, []);
});

test('a packed branch resolves by exact name beside a differently spelled loose branch', async (t) => {
  const loose = 'refs/remotes/origin/release/2.x';
  const packed = 'refs/remotes/origin/Release/2.x';
  const mixed = (target: string) => repository(t, {
    'packed-refs': `${commitSha} ${packed}\n`,
    [loose]: `${commitSha}\n`,
    [remoteHead]: `ref: ${target}\n`,
  });
  const both = fakeGit([[packed, ''], [loose, '']]);
  assert.equal(await resolveTaskBaseBranch(mixed(packed), remoteHead, both.read), 'Release/2.x');
  assert.equal(await resolveTaskBaseBranch(mixed(loose), remoteHead, both.read), 'release/2.x');
  assert.deepEqual(both.calls.map((args) => args.at(-1)), [packed]);
  const looseOnly = fakeGit([[loose, '']]);
  await assert.rejects(resolveTaskBaseBranch(mixed(packed), remoteHead, looseOnly.read), notOneBranch);
});

test('a ref to another object type is not a remote branch but still shadows origin/HEAD', async (t) => {
  const main = 'refs/remotes/origin/main';
  const tag = objectFile('tag', `object ${commitSha}\ntype commit\ntag v1\n\nbase\n`);
  const blob = objectFile('blob', 'base\n');
  const none = fakeGit([]);
  for (const [type, object] of [['tag', tag], ['blob', blob]] as const) {
    const loose = repository(t, { ...object.files, [main]: `${object.sha}\n`, [remoteHead]: `ref: ${main}\n` });
    await assert.rejects(resolveTaskBaseBranch(loose, remoteHead, none.read), notOneBranch, type);
    const packed = packedRepository(t, main);
    const git = fakeGit([[main, '', type]]);
    await assert.rejects(resolveTaskBaseBranch(packed, remoteHead, git.read), notOneBranch, type);
    for (const shadow of ['refs/heads/origin/HEAD', 'refs/tags/origin/HEAD']) {
      const shadowed = repository(t, {
        ...object.files, [main]: `${commitSha}\n`, [shadow]: `${object.sha}\n`, [remoteHead]: `ref: ${main}\n`,
      });
      await assert.rejects(resolveTaskBaseBranch(shadowed, 'origin/HEAD', none.read), /origin\/HEAD is ambiguous/);
      const listed = fakeGit([[main, ''], [shadow, '', type]]);
      await assert.rejects(resolveTaskBaseBranch(packed, 'origin/HEAD', listed.read), /origin\/HEAD is ambiguous/);
    }
  }
  assert.deepEqual(none.calls, []);
});
