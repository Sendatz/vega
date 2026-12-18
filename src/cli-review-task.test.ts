import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { defaultVerdictLedgerPath, loadVerdictLedger } from './core/verdict-ledger.js';
import { defaultWorkStorePath } from './core/work.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';
import type { RepoFixture } from './work-cli.test.fixture.js';

function offlineEnv(fx: RepoFixture): NodeJS.ProcessEnv {
  const env = envWithoutGh(fx.env, fx.root);
  return { ...env, PATH: `${join(fx.root, 'no-gh-bin')}${delimiter}${dirname(process.execPath)}` };
}

function commitAdmission(fx: RepoFixture, worktree: string, value: string): string {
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

function linkPr(fx: RepoFixture, taskId: string, pr: number): void {
  const path = defaultWorkStorePath(fx.stateDir());
  const store = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> & {
    items: Array<Record<string, unknown>>;
  };
  const items = store.items.map((item) => item.id === taskId ? { ...item, pr } : item);
  writeFileSync(path, `${JSON.stringify({ ...store, items }, null, 2)}\n`);
}

function ledgerBytes(fx: RepoFixture): Buffer {
  return readFileSync(defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }));
}

function genericReview(prRef: string, summary: string): string[] {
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

async function rejectedFixture(t: test.TestContext, linkedPr?: number) {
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

test('a prelinked numeric PR rejection cannot be overwritten through a hash alias', async (t) => {
  const { fx, env, worktree } = await rejectedFixture(t, 42);
  const before = ledgerBytes(fx);

  const overwrite = await fx.run(genericReview('#42', 'same content appears fixed'), { env, cwd: worktree });

  assert.notEqual(overwrite.code, 0, overwrite.stdout);
  assert.match(overwrite.stderr, /This change was already rejected\. Modify the change and run checks again\./);
  assert.deepEqual(ledgerBytes(fx), before);

  const selfReview = await fx.run([
    'pr', 'record-review', '--pr', '#42', '--owner', 'alternate-owner', '--verifier', 'builder',
    '--decision', 'pass', '--summary', 'owner uses an alternate author', '--evidence', 'exercised the reviewed head',
  ], { env, cwd: worktree });
  assert.notEqual(selfReview.code, 0, selfReview.stdout);
  assert.match(selfReview.stderr, /Reviewer must differ from the owner \(builder\)\./);
  assert.deepEqual(ledgerBytes(fx), before);
});

test('inverse modern and legacy work aliases cannot overwrite a prelinked numeric rejection', async (t) => {
  const { fx, env, worktree } = await rejectedFixture(t, 42);
  const before = ledgerBytes(fx);

  for (const prRef of ['work:task-1', 'work:w1']) {
    const overwrite = await fx.run(genericReview(prRef, 'same content appears fixed'), { env, cwd: worktree });
    assert.notEqual(overwrite.code, 0, overwrite.stdout);
    assert.match(overwrite.stderr, /This change was already rejected\. Modify the change and run checks again\./);
  }
  assert.deepEqual(ledgerBytes(fx), before);
});

test('linking a numeric PR after rejection cannot add a positive alias verdict', async (t) => {
  const { fx, env, worktree } = await rejectedFixture(t);
  linkPr(fx, 'task-1', 42);
  const before = ledgerBytes(fx);

  const overwrite = await fx.run(genericReview('#42', 'same content appears fixed'), { env, cwd: worktree });

  assert.notEqual(overwrite.code, 0, overwrite.stdout);
  assert.match(overwrite.stderr, /This change was already rejected\. Modify the change and run checks again\./);
  assert.deepEqual(ledgerBytes(fx), before);
});

test('an unrelated PR keeps generic semantics and a changed linked head can be positive without a gate-stage match', async (t) => {
  const { fx, env, worktree } = await rejectedFixture(t, 42);
  const workPath = defaultWorkStorePath(fx.stateDir());
  const workBefore = readFileSync(workPath);

  const unrelated = await fx.run(genericReview('99', 'independent PR review'), { env, cwd: worktree });
  assert.equal(unrelated.code, 0, `${unrelated.stdout}\n${unrelated.stderr}`);

  const changedHead = commitAdmission(fx, worktree, 'admitted');
  const positive = await fx.run(genericReview('#42', 'changed content verified'), { env, cwd: worktree });
  assert.equal(positive.code, 0, `${positive.stdout}\n${positive.stderr}`);
  assert.deepEqual(readFileSync(workPath), workBefore);

  const ledger = await loadVerdictLedger(defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }));
  assert.equal(ledger.find((entry) => entry.prRef === '42')?.decision, 'pass');
  assert.equal(ledger.find((entry) => entry.prRef === '42')?.headSha, changedHead);
  assert.equal(ledger.find((entry) => entry.prRef === '99')?.decision, 'pass');
});
