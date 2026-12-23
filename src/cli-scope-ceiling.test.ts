import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { tryCommitAllLooseSync } from './core/git.js';
import { defaultWorkStorePath } from './core/work.js';
import type { WorkItem, WorkSplitFields } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

const reproScript = "require('node:test')('module exports positive value',async()=>{const m=await import('./mod.js');require('node:assert/strict').ok(Object.values(m).every(v=>typeof v==='number'||typeof v==='boolean'));});";

function commitFile(wt: string, relPath: string, content: string, message: string, git: (cwd: string, ...args: string[]) => string): void {
  writeFileSync(join(wt, relPath), content);
  if (tryCommitAllLooseSync(wt, { message }) === undefined) {
    git(wt, 'add', '.');
    git(wt, 'commit', '-m', message);
  }
}

const readItems = (storePath: string) => (JSON.parse(readFileSync(storePath, 'utf8')) as { items: Array<WorkItem & WorkSplitFields> }).items;

test('task run-checks hard-blocks diffs exceeding --hard-max-diff-lines or over budget after two failed reviews', async (t) => {
  const fx = makeFixture(t, { 'mod.js': 'export const a = 1;\n' });
  const storePath = defaultWorkStorePath(fx.stateDir());
  assert.equal((await fx.run(['task', 'add', 'Oversized change', '--change', '--expected-result', 'exports updated values', '--owner', 'builder', '--json'])).code, 0);
  assert.equal((await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--json', '--', process.execPath, '-e', reproScript])).code, 0);
  const wt = readItems(storePath)[0]?.binding.worktreeRoot ?? '';
  commitFile(wt, 'mod.js', 'export const a = 2;\nexport const b = 3;\nexport const c = 4;\nexport const d = 5;\n', 'four-line diff', fx.git);

  const inverted = await fx.run(['task', 'run-checks', 'task-1', '--max-diff-lines', '5', '--hard-max-diff-lines', '4', '--json']);
  assert.equal(inverted.code, 1);
  assert.match(inverted.stderr, /must be >= --max-diff-lines/);

  const hardBlocked = await fx.run(['task', 'run-checks', 'task-1', '--max-diff-lines', '2', '--hard-max-diff-lines', '3', '--json']);
  assert.equal(hardBlocked.code, 1);
  const hardOut = JSON.parse(hardBlocked.stdout) as { item: { stage: string }; outcome: { passed: boolean; reason: string; failure: { failing: string[] } }; next: string };
  assert.equal(hardOut.item.stage, 'in-progress');
  assert.deepEqual(hardOut.outcome.failure.failing, ['scope-budget']);
  assert.match(hardOut.outcome.reason, /exceed hard ceiling 3 \(split required\)/);
  assert.match(hardOut.next, /split or narrow task-1/);

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    commitFile(wt, 'mod.js', `export const a = ${attempt + 10};\nexport const b = 3;\nexport const c = 4;\n`, `attempt ${attempt}`, fx.git);
    assert.equal((await fx.run(['task', 'run-checks', 'task-1', '--max-diff-lines', '2', '--hard-max-diff-lines', '10', '--json'])).code, 0);
    assert.equal((await fx.run(['task', 'record-review', 'task-1', '--fail', '--by', `reviewer-${attempt}`, '--evidence', 'ran check', '--summary', `issue ${attempt}`, '--json'])).code, 0);
  }

  commitFile(wt, 'mod.js', 'export const a = 99;\nexport const b = 3;\nexport const c = 4;\n', 'third over-budget attempt', fx.git);
  const retryBlocked = await fx.run(['task', 'run-checks', 'task-1', '--max-diff-lines', '2', '--hard-max-diff-lines', '10', '--json']);
  assert.equal(retryBlocked.code, 1);
  assert.match((JSON.parse(retryBlocked.stdout) as { outcome: { reason: string } }).outcome.reason, /exceed budget 2 after 2 failed reviews/);

  commitFile(wt, 'mod.js', 'export const a = 2;\n', 'narrowed diff within budget', fx.git);
  assert.equal((await fx.run(['task', 'run-checks', 'task-1', '--max-diff-lines', '2', '--hard-max-diff-lines', '10', '--json'])).code, 0);
  assert.equal(readItems(storePath)[0]?.stage, 'checks-passed');
});
