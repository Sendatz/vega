import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { scopeTargetKey } from './core/scope-decision.js';
import { defaultWorkStorePath, scopeTargetForReview } from './core/work.js';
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

test('task split creates isolated child tasks after an independent split review and updates task next', async (t) => {
  const fx = makeFixture(t, { 'mod.js': 'export const count = 1;\n' });
  const storePath = defaultWorkStorePath(fx.stateDir());
  assert.equal((await fx.run(['task', 'add', 'Build analytics endpoint and UI', '--change', '--expected-result', 'analytics endpoint and UI render metrics', '--owner', 'builder', '--harness', 'claude', '--model', 'claude-sonnet-5-6', '--json'])).code, 0);
  assert.equal((await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--json', '--', process.execPath, '-e', reproScript])).code, 0);

  const childrenInput = JSON.stringify([
    { title: 'Add pure analytics aggregator', expectedResult: 'aggregates metrics in memory' },
    { title: 'Wire analytics API route', expectedResult: 'GET /api/v2/analytics serves aggregated metrics' },
  ]);
  const runSplit = () => runCliInProcess(['--cwd', fx.repo, '--home', fx.home, 'task', 'split', 'task-1', '--children', '-', '--json'], { cwd: fx.repo, env: fx.env, input: childrenInput });

  const premature = await runSplit();
  assert.equal(premature.code, 1);
  assert.match(premature.stderr, /no current independent split decision/);

  const parentWt = readItems(storePath)[0]?.binding.worktreeRoot ?? '';
  commitFile(parentWt, 'mod.js', 'export const count = 2;\nexport const ui = true;\nexport const extra = 3;\n', 'bundled change', fx.git);
  assert.equal((await fx.run(['task', 'run-checks', 'task-1', '--max-diff-lines', '1', '--json'])).code, 0);
  const gatedItem = readItems(storePath)[0];
  assert.ok(gatedItem !== undefined);
  const target = scopeTargetForReview(gatedItem);
  assert.ok(target !== undefined);

  assert.equal((await fx.run(['task', 'record-review', 'task-1', '--fail', '--by', 'reviewer', '--evidence', 'inspected diff', '--summary', 'split logic from UI', '--scope-target', scopeTargetKey(target), '--scope-decision', 'split', '--scope-reason', 'Stage pure logic before UI wiring', '--json'])).code, 0);

  const actionsBefore = JSON.parse((await fx.run(['task', 'next', '--json'])).stdout) as Array<{ id: string; actor: string; command?: string }>;
  assert.equal(actionsBefore[0]?.actor, 'none');
  assert.equal(actionsBefore[0]?.command, 'svega task split task-1 --children <file|->');

  const splitRes = await runSplit();
  assert.equal(splitRes.code, 0, `${splitRes.stdout}\n${splitRes.stderr}`);
  const splitJson = JSON.parse(splitRes.stdout) as {
    parent: WorkItem & WorkSplitFields;
    children: Array<WorkItem & WorkSplitFields>;
    progress: { parentId: string; childIds: string[]; pendingLeafIds: string[]; complete: boolean };
  };
  assert.deepEqual(splitJson.progress, { parentId: 'task-1', childIds: ['task-2', 'task-3'], pendingLeafIds: ['task-2', 'task-3'], complete: false });
  assert.deepEqual(splitJson.parent.splitInto?.childIds, ['task-2', 'task-3']);
  for (let index = 0; index < splitJson.children.length; index += 1) {
    const child = splitJson.children[index];
    assert.ok(child !== undefined);
    assert.equal(child.stage, 'created');
    assert.equal(child.harness, 'claude');
    assert.equal(child.model, 'claude-sonnet-5-6');
    assert.equal(child.splitFrom?.parentId, 'task-1');
    assert.equal(child.splitFrom?.position, index);
    assert.equal(existsSync(child.binding.worktreeRoot), true);
  }

  const duplicate = await runSplit();
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /already split into task-2, task-3/);

  const actionsAfter = JSON.parse((await fx.run(['task', 'next', '--json'])).stdout) as Array<{ id: string; actor: string; action: string }>;
  assert.equal(actionsAfter.find((entry) => entry.id === 'task-1')?.action, 'split into task-2, task-3 (waiting on task-2, task-3)');
  assert.equal(actionsAfter.find((entry) => entry.id === 'task-2')?.actor, 'owner');
  assert.equal(actionsAfter.find((entry) => entry.id === 'task-3')?.actor, 'owner');
});
