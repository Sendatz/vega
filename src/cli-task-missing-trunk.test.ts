import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import type { WorkItem } from './types.js';
import { makeFixture, type RepoFixture } from './work-cli.test.fixture.js';

const files = { 'calc.cjs': 'module.exports=()=>0;\n' };
const probe = 'import assert from "node:assert/strict";import test from "node:test";import calc from "./calc.cjs";test("calc returns one",()=>assert.equal(calc(),1));';

function item(f: RepoFixture): WorkItem {
  const store = JSON.parse(readFileSync(defaultWorkStorePath(f.stateDir()), 'utf8')) as { readonly items: readonly WorkItem[] };
  const found = store.items[0];
  assert.ok(found);
  return found;
}

async function task(f: RepoFixture, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await f.run(['task', ...args], env === undefined ? {} : { env });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return result.stdout;
}

const shellTapProbe = `PATH=/usr/bin:/bin
if grep -q '()=>1' calc.cjs; then
  printf "TAP version 13\\n# Subtest: calc returns one\\nok 1 - calc returns one\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 0
else
  printf "TAP version 13\\n# Subtest: calc returns one\\nnot ok 1 - calc returns one\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  failureType: 'testCodeFailure'\\n  error: '0 !== 1'\\n  code: 'ERR_ASSERTION'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 1
fi`;

async function reproduce(f: RepoFixture, id: string): Promise<void> {
  if (process.platform !== 'win32') {
    await task(f, ['reproduce', id, '--', '/bin/sh', '-c', shellTapProbe]);
    return;
  }
  await task(f, ['reproduce', id, '--', process.execPath, '--test-reporter=tap', '--input-type=module', '-e', probe]);
}

async function reviewed(f: RepoFixture, addArgs: readonly string[]): Promise<{ readonly root: string; readonly head: string }> {
  await task(f, ['add', 'Return one', '--bug', '--owner', 'worker', ...addArgs]);
  await reproduce(f, 'task-1');
  const root = item(f).binding.worktreeRoot;
  writeFileSync(join(root, 'calc.cjs'), 'module.exports=()=>1;\n');
  f.git(root, 'add', 'calc.cjs');
  f.git(root, 'commit', '-m', 'Return one');
  const head = f.git(root, 'rev-parse', 'HEAD');
  await task(f, ['run-checks', 'task-1']);
  await task(f, ['record-review', 'task-1', '--by', 'other', '--pass', '--evidence', 'Verified the changed behavior']);
  assert.equal(item(f).stage, 'review-passed');
  return { root, head };
}

function assertUnmerged(f: RepoFixture, output: string): void {
  assert.equal(item(f).stage, 'review-passed');
  assert.equal('landing' in item(f), false);
  assert.doesNotMatch(output, /rebase (?:onto )?(?:HEAD|task)\b/);
}

for (const command of ['status', 'next']) {
  test(`task ${command} infers no local merge without a trunk, then observes a real fast-forward`, async (t) => {
    const f = makeFixture(t, files);
    const { head } = await reviewed(f, ['--base', 'main']);
    f.git(f.repo, 'branch', '-m', 'main', 'parked');

    assertUnmerged(f, await task(f, [command]));

    f.git(f.repo, 'branch', '-m', 'parked', 'main');
    f.git(f.repo, 'merge', '--ff-only', head);
    await task(f, [command]);
    assert.equal(item(f).stage, 'merged');
    assert.equal('landing' in item(f), true);
  });

  test(`task ${command} observes a merge into a bound base branch with a non-default name`, async (t) => {
    const f = makeFixture(t, files);
    f.git(f.repo, 'branch', '-m', 'main', 'develop');
    const { head } = await reviewed(f, ['--base', 'develop']);

    assertUnmerged(f, await task(f, [command]));

    f.git(f.repo, 'merge', '--ff-only', head);
    await task(f, [command]);
    assert.equal(item(f).stage, 'merged');
  });
}

for (const base of ['HEAD', '@', 'sha']) {
  test(`a task bound to base ${base} is not merged when no trunk resolves`, async (t) => {
    const f = makeFixture(t, files);
    const ref = base === 'sha' ? f.git(f.repo, 'rev-parse', 'HEAD') : base;
    const { head } = await reviewed(f, ['--base', ref]);
    f.git(f.repo, 'branch', '-m', 'main', 'parked');
    f.git(f.repo, 'checkout', '--detach', head);

    assertUnmerged(f, await task(f, ['status']));
    assertUnmerged(f, await task(f, ['next']));
  });
}

for (const base of ['task', 'origin/task']) {
  test(`its own ref ${base} does not count as a trunk for the task branch`, async (t) => {
    const f = makeFixture(t, files);
    f.git(f.repo, 'branch', '-m', 'main', 'parked');
    const root = join(f.root, 'task tree ü', 'repo');
    f.git(f.repo, 'worktree', 'add', '-b', 'task', root);
    f.git(root, 'update-ref', 'refs/remotes/origin/task', 'HEAD');
    await task(f, ['add', 'Own ref', '--bug', '--owner', 'worker', '--base', base, '--worktree', root]);
    await reproduce(f, 'task-1');
    writeFileSync(join(root, 'calc.cjs'), 'module.exports=()=>1;\n');
    f.git(root, 'commit', '-am', 'Return one');
    f.git(root, 'update-ref', 'refs/remotes/origin/task', 'HEAD');
    await task(f, ['run-checks', 'task-1']);
    await task(f, ['record-review', 'task-1', '--by', 'other', '--pass', '--evidence', 'Read']);

    assertUnmerged(f, await task(f, ['status']));
    assertUnmerged(f, await task(f, ['next']));
  });
}

test('a remote merge is still observed when no trunk resolves', async (t) => {
  const f = makeFixture(t, files);
  const { head } = await reviewed(f, ['--base', 'main']);
  f.git(f.repo, 'branch', '-m', 'main', 'parked');
  const bin = join(f.root, 'fake-gh');
  mkdirSync(bin);
  const pr = JSON.stringify({ number: 7, state: 'MERGED', headRefOid: head, mergedAt: '2026-01-01T00:00:00Z' });
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s' '${pr}'\n`);
  chmodSync(join(bin, 'gh'), 0o755);

  await task(f, ['status'], { ...f.env, PATH: `${bin}${delimiter}${f.env.PATH}` });

  assert.equal(item(f).stage, 'merged');
});

test('several open tasks without a trunk stay unmerged and keep their own heads', async (t) => {
  const f = makeFixture(t, files);
  f.git(f.repo, 'branch', '-m', 'main', 'develop');
  const bases = { 'task-1': 'develop', 'task-2': f.git(f.repo, 'rev-parse', 'HEAD') };
  const items = () => (JSON.parse(readFileSync(defaultWorkStorePath(f.stateDir()), 'utf8')) as { readonly items: readonly WorkItem[] }).items;
  const heads: Record<string, string> = {};
  for (const [id, base] of Object.entries(bases)) {
    await task(f, ['add', `Return one for ${id}`, '--bug', '--owner', 'worker', '--base', base]);
    await reproduce(f, id);
    const root = items().find((entry) => entry.id === id)?.binding.worktreeRoot;
    assert.ok(root);
    writeFileSync(join(root, 'calc.cjs'), 'module.exports=()=>1;\n');
    f.git(root, 'commit', '-am', `Return one for ${id}`);
    heads[id] = f.git(root, 'rev-parse', 'HEAD');
    await task(f, ['run-checks', id]);
    await task(f, ['record-review', id, '--by', 'other', '--pass', '--evidence', 'Read']);
  }

  const { observed } = JSON.parse(await task(f, ['status', '--json'])) as { readonly observed: Readonly<Record<string, { readonly branchHeadSha?: string }>> };
  assert.deepEqual(Object.fromEntries(Object.entries(observed).map(([id, seen]) => [id, seen.branchHeadSha])), heads);
  await task(f, ['next']);
  assert.deepEqual(items().map(({ id, stage }) => [id, stage]), [['task-1', 'review-passed'], ['task-2', 'review-passed']]);
});
