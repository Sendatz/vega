import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import type test from 'node:test';
import { defaultVerdictLedgerPath } from './core/verdict-ledger.js';
import { defaultWorkStorePath } from './core/work.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';
import type { RepoFixture } from './work-cli.test.fixture.js';

function offlineEnv(fx: RepoFixture): NodeJS.ProcessEnv {
  const env = envWithoutGh(fx.env, fx.root);
  return { ...env, PATH: `${join(fx.root, 'no-gh-bin')}${delimiter}${dirname(process.execPath)}` };
}

export function commitAdmission(fx: RepoFixture, worktree: string, value: string): string {
  writeFileSync(join(worktree, 'app.js'), `export const admission = '${value}';\n`);
  fx.git(worktree, 'add', 'app.js');
  fx.git(worktree, 'commit', '-m', `set admission ${value}`);
  return fx.git(worktree, 'rev-parse', 'HEAD');
}

function worktreePath(fx: RepoFixture): string {
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
    readonly items: readonly { readonly binding: { readonly worktreeRoot: string } }[];
  };
  const worktree = store.items[0]?.binding.worktreeRoot;
  assert.ok(worktree);
  return worktree;
}

export function linkPr(fx: RepoFixture, taskId: string, pr: number): void {
  const path = defaultWorkStorePath(fx.stateDir());
  const store = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> & {
    items: Array<Record<string, unknown>>;
  };
  const items = store.items.map((item) => item.id === taskId ? { ...item, pr } : item);
  writeFileSync(path, `${JSON.stringify({ ...store, items }, null, 2)}\n`);
}

export function ledgerBytes(fx: RepoFixture): Buffer {
  return readFileSync(defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }));
}

export function genericReview(prRef: string, summary: string): string[] {
  return [
    'pr', 'record-review', '--pr', prRef, '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', summary, '--evidence', 'exercised the reviewed head',
  ];
}

const admissionTest = [
  "import assert from 'node:assert/strict';",
  "import test from 'node:test';",
  "test('app.js exports a scenario admission value', async () => {",
  "  const { admission } = await import('./app.js');",
  "  assert.ok(['initial', 'rejected', 'admitted'].includes(admission), `unexpected admission: ${admission}`);",
  '});',
].join('\n');

export async function rejectedFixture(t: test.TestContext, linkedPr?: number) {
  const fx = makeFixture(t, { 'app.js': "export const admission = 'initial';\n" });
  const env = offlineEnv(fx);
  const add = await fx.run(['task', 'add', 'Admit verified work', '--change', '--owner', 'builder'], { env });
  assert.equal(add.code, 0, add.stderr);
  const worktree = worktreePath(fx);
  if (linkedPr !== undefined) linkPr(fx, 'task-1', linkedPr);
  const reproduced = await fx.run([
    'task', 'reproduce', 'task-1', '--accept-passing-base', '--',
    process.execPath, '--test-reporter=tap', '--input-type=module', '-e', admissionTest,
  ], { env });
  assert.equal(reproduced.code, 0, `${reproduced.stdout}\n${reproduced.stderr}`);
  const rejectedHead = commitAdmission(fx, worktree, 'rejected');
  const checks = await fx.run(['task', 'run-checks', 'task-1'], { env });
  assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
  const failed = await fx.run([
    'task', 'record-review', 'task-1', '--fail', '--by', 'reviewer',
    '--evidence', 'exercised rejection path', '--summary', 'admission literal is unsafe',
  ], { env });
  assert.equal(failed.code, 0, failed.stderr);
  return { fx, env, worktree, rejectedHead };
}
