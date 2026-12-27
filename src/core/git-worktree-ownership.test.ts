import assert from 'node:assert/strict';
import fs, { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { entryPoints, makeRepo } from './git-linked-tree.test.fixture.js';

interface Hook {
  readonly step: 'mkdirSync' | 'unlinkSync' | 'writeFileSync';
  readonly matches: (target: string | number, data: unknown) => boolean;
  readonly act: (target: string | number) => void;
  readonly interrupts: boolean;
}

interface Site {
  readonly root: string;
  readonly dest: string;
  readonly branch: string;
  readonly keep: (path: string, text: string) => void;
}

const directory = 'directory';
const body = 'whole body\n';
const written = 'whole ';
const peerRef = `${'b'.repeat(40)}\n`;

const before = (step: 'mkdirSync' | 'unlinkSync', path: string, act: () => void): Hook =>
  ({ step, matches: (target) => target === path, act, interrupts: false });

const interruptWrite = (act: () => void): Hook => ({
  step: 'writeFileSync',
  matches: (_target, data) => String(data) === body,
  act: (target) => {
    writeFileSync(target, written);
    act();
  },
  interrupts: true,
});

const inode = (path: string): bigint => lstatSync(path, { bigint: true }).ino;

function contents(root: string): Map<string, string> {
  return new Map(readdirSync(root, { recursive: true, withFileTypes: true }).map((entry): [string, string] => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isFile() ? readFileSync(path, 'latin1') : directory];
  }));
}

async function assertHooksAbort(t: TestContext, hooks: readonly Hook[], run: () => Promise<boolean>): Promise<void> {
  const reason = hooks.some((hook) => hook.interrupts) ? /^Interrupted write$/ : /^EEXIST\b/;
  const pending = new Set(hooks);
  const failures: unknown[] = [];
  const mocks = hooks.map((hook) => {
    const original = fs[hook.step];
    return t.mock.method(fs, hook.step, (target: string | number, ...rest: unknown[]): unknown => {
      if (pending.has(hook) && hook.matches(target, rest[0])) {
        pending.delete(hook);
        try {
          hook.act(target);
        } catch (error) {
          failures.push(error);
          throw error;
        }
        if (hook.interrupts) throw new Error('Interrupted write');
      }
      return Reflect.apply(original, fs, [target, ...rest]);
    });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(run, (error: unknown) => error instanceof Error && error.name === 'LinkedWorktreeWriteError'
      && error.cause instanceof Error && reason.test(error.cause.message));
  } finally {
    for (const mocked of mocks) mocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(failures, []);
  assert.equal(pending.size, 0, 'every planned interruption must happen');
}

async function assertOnlyPeersRemain(t: TestContext, plan: (site: Site) => readonly Hook[]): Promise<void> {
  const { root, repo, blob, tree, commit, branchFile } = makeRepo(t);
  const empty = tree();
  const sha = commit(tree(
    ['100644', 'a.txt', blob('a\n')],
    ['100644', 'b.txt', blob('b\n')],
    ['100644', 'c.txt', blob(body)],
    ['40000', 'first', empty],
    ['40000', 'second', empty],
  ));
  writeFileSync(branchFile('main'), `${sha}\n`);
  const expected = contents(root);

  for (const [name, add] of Object.entries(entryPoints)) {
    const dest = join(root, name);
    const topic = `topic-${name}`;
    const inodes = new Map<string, bigint>();
    const keep = (path: string, text: string): void => {
      expected.set(path, text);
      inodes.set(path, inode(path));
    };
    const hooks = plan({ root, dest, branch: branchFile(topic), keep });
    await assertHooksAbort(t, hooks, () => add(repo, dest, topic, sha));
    assert.deepEqual(contents(root), expected);
    for (const [path, original] of inodes) assert.equal(inode(path), original, path);
  }
}

test('linked checkouts keep a competing empty directory created after an empty sibling', (t) =>
  assertOnlyPeersRemain(t, ({ dest, keep }) => [before('mkdirSync', join(dest, 'second'), () => {
    assert.ok(lstatSync(join(dest, 'first')).isDirectory());
    mkdirSync(join(dest, 'second'));
    keep(dest, directory);
    keep(join(dest, 'second'), directory);
  })]));

test('linked checkouts keep a competing destination created after preflight', (t) =>
  assertOnlyPeersRemain(t, ({ dest, keep }) => [before('mkdirSync', dest, () => {
    mkdirSync(dest);
    writeFileSync(join(dest, 'notes.txt'), 'peer\n');
    keep(dest, directory);
    keep(join(dest, 'notes.txt'), 'peer\n');
  })]));

test('linked checkouts keep a competing branch created after preflight', (t) =>
  assertOnlyPeersRemain(t, ({ dest, branch, keep }) => [before('mkdirSync', dest, () => {
    writeFileSync(branch, peerRef, { flag: 'wx' });
    keep(branch, peerRef);
  })]));

test('linked checkouts leave nothing behind after a partial file write', (t) =>
  assertOnlyPeersRemain(t, ({ dest }) => [interruptWrite(() => {
    assert.equal(readFileSync(join(dest, 'c.txt'), 'utf8'), written);
  })]));

test('linked checkout rollback keeps files, directories and branches that peers replaced or edited', (t) =>
  assertOnlyPeersRemain(t, ({ root, dest, branch, keep }) => [
    interruptWrite(() => {
      appendFileSync(join(dest, 'c.txt'), 'peer\n');
      keep(join(dest, 'c.txt'), `${written}peer\n`);
    }),
    before('unlinkSync', join(dest, 'b.txt'), () => {
      const spare = join(root, 'spare');
      writeFileSync(spare, 'a\n');
      renameSync(spare, join(dest, 'a.txt'));
      mkdirSync(spare);
      rmdirSync(join(dest, 'first'));
      renameSync(spare, join(dest, 'first'));
      writeFileSync(branch, peerRef);
      keep(dest, directory);
      keep(join(dest, 'a.txt'), 'a\n');
      keep(join(dest, 'first'), directory);
      keep(branch, peerRef);
    }),
  ]));
