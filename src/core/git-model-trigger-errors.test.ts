import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { computeModelTriggerPaths, readModelTriggerPaths, tryCommitAllLooseSync, tryExecGitSyncInProcess } from './git.js';
import { withAmbientEnv } from './signing-env.js';

const base = 'b'.repeat(40);
const gitEnv: NodeJS.ProcessEnv = {
  ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
};

type Query = 'committed' | 'staged' | 'unstaged' | 'untracked' | 'stagedFromBase' | 'headRef';

function classify(args: readonly string[]): Query {
  if (args[0] === 'for-each-ref') return 'headRef';
  if (args[0] === 'ls-files') return 'untracked';
  if (args.includes(`${base}..HEAD`)) return 'committed';
  if (!args.includes('--cached')) return 'unstaged';
  return args.includes('HEAD') ? 'staged' : 'stagedFromBase';
}

function reader(responses: Partial<Record<Query, string | Error>>) {
  const queries: Query[] = [];
  const read = async (args: readonly string[]): Promise<string> => {
    const query = classify(args);
    queries.push(query);
    const response = responses[query];
    if (response === undefined) throw new Error(`unexpected query: git ${args.join(' ')}`);
    if (response instanceof Error) throw response;
    return response;
  };
  return { read, queries };
}

function repository(t: TestContext, headRef?: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-model-trigger-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.git', 'objects'), { recursive: true });
  mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(root, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');
  if (headRef !== undefined) writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), headRef);
  return root;
}

const complete = {
  committed: 'z.ts\0shared.ts\0', staged: 'shared.ts\0b.ts\0', unstaged: 'a.ts\0', untracked: 'new.ts\0',
};

test('model triggers are the sorted union of every Git query', async (t) => {
  const { read } = reader(complete);
  assert.deepEqual(await readModelTriggerPaths(repository(t, `${'a'.repeat(40)}\n`), base, read),
    ['a.ts', 'b.ts', 'new.ts', 'shared.ts', 'z.ts']);
});

for (const query of ['committed', 'staged', 'unstaged', 'untracked'] as const) {
  test(`model triggers reject with the original error when the ${query} query fails`, async (t) => {
    const failure = Object.assign(new Error(`Command failed: git ${query}`), { code: 128, stderr: 'fatal: unreadable\n' });
    const { read } = reader({ ...complete, [query]: failure });
    await assert.rejects(readModelTriggerPaths(repository(t, `${'a'.repeat(40)}\n`), base, read),
      (error) => error === failure);
  });
}

test('model triggers on an unborn branch compare the index with the base', async (t) => {
  const { read, queries } = reader({
    headRef: '', stagedFromBase: 'staged.ts\0', unstaged: 'edited.ts\0', untracked: 'new.ts\0',
  });
  assert.deepEqual(await readModelTriggerPaths(repository(t), base, read), ['edited.ts', 'new.ts', 'staged.ts']);
  assert.deepEqual([...queries].sort(), ['headRef', 'stagedFromBase', 'unstaged', 'untracked']);
});

for (const query of ['headRef', 'stagedFromBase'] as const) {
  test(`model triggers on an unborn branch reject when the ${query} query fails`, async (t) => {
    const failure = new Error(`Command failed: git ${query}`);
    const { read } = reader({ headRef: '', stagedFromBase: '', unstaged: '', untracked: '', [query]: failure });
    await assert.rejects(readModelTriggerPaths(repository(t), base, read), (error) => error === failure);
  });
}

for (const [name, headRef, listed] of [
  ['corrupt', 'not a commit\n', ''],
  ['packed', undefined, 'refs/heads/main\n'],
] as const) {
  test(`model triggers do not treat a ${name} branch ref as unborn`, async (t) => {
    const failure = new Error("fatal: bad revision 'HEAD'");
    const { read } = reader({ ...complete, headRef: listed, committed: failure });
    await assert.rejects(readModelTriggerPaths(repository(t, headRef), base, read), (error) => error === failure);
  });
}

test('model triggers do not treat the reftable HEAD placeholder as unborn', async (t) => {
  const root = repository(t);
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/.invalid\n');
  const { read } = reader(complete);
  assert.deepEqual(await readModelTriggerPaths(root, base, read), ['a.ts', 'b.ts', 'new.ts', 'shared.ts', 'z.ts']);
});

test('computeModelTriggerPaths keeps the in-process result and rejects an unreadable repository', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-model-trigger-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await withAmbientEnv(gitEnv, async () => {
    assert.notEqual(tryExecGitSyncInProcess(root, ['init', '-q', '-b', 'main']), undefined);
    writeFileSync(join(root, 'tracked.ts'), 'one\n');
    const head = tryCommitAllLooseSync(root, { message: 'fixture' });
    assert.ok(head !== undefined);
    assert.deepEqual(await computeModelTriggerPaths(root, head), []);
    writeFileSync(join(root, 'tracked.ts'), 'two\n');
    writeFileSync(join(root, 'added.ts'), 'new\n');
    assert.deepEqual(await computeModelTriggerPaths(root, head), ['added.ts', 'tracked.ts']);
    rmSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, '.git'), 'not a gitfile\n');
    await assert.rejects(computeModelTriggerPaths(root, head), { code: 128, stderr: /invalid gitfile format/ });
  });
});

test('computeModelTriggerPaths does not reuse repository state cached before .git was replaced', async (t) => {
  const outer = realpathSync(mkdtempSync(join(tmpdir(), 'svega-model-trigger-')));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const root = join(outer, 'repo');
  const index = join(outer, 'index');
  mkdirSync(root);
  const head = withAmbientEnv(gitEnv, () => {
    assert.notEqual(tryExecGitSyncInProcess(root, ['init', '-q', '-b', 'main']), undefined);
    writeFileSync(join(root, 'tracked.ts'), 'one\n');
    return tryCommitAllLooseSync(root, { message: 'fixture' });
  });
  assert.ok(head !== undefined);
  copyFileSync(join(root, '.git', 'index'), index);
  await withAmbientEnv({ ...gitEnv, GIT_INDEX_FILE: index }, async () => {
    assert.deepEqual(await computeModelTriggerPaths(root, head), []);
    rmSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, '.git'), 'not a gitfile\n');
    await assert.rejects(computeModelTriggerPaths(root, head), { code: 128, stderr: /invalid gitfile format/ });
  });
});
