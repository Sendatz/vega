import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { files, reproduce, task } from './cli-task-missing-trunk.test.fixture.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { defaultWorkStorePath } from './core/work.js';
import type { WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('task status observes distinct branch heads across open tasks when no trunk resolves', async (t) => {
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
    heads[id] = tryCommitAllLooseSync(root, { message: `Return one for ${id}` })
      ?? (f.git(root, 'commit', '-am', `Return one for ${id}`), f.git(root, 'rev-parse', 'HEAD'));
    await task(f, ['run-checks', id]);
    await task(f, ['record-review', id, '--by', 'other', '--pass', '--evidence', 'Read']);
  }

  const { observed } = JSON.parse(await task(f, ['status', '--json'])) as { readonly observed: Readonly<Record<string, { readonly branchHeadSha?: string }>> };
  assert.deepEqual(Object.fromEntries(Object.entries(observed).map(([id, seen]) => [id, seen.branchHeadSha])), heads);
  assert.deepEqual(items().map(({ id, stage }) => [id, stage]), [['task-1', 'review-passed'], ['task-2', 'review-passed']]);
});
