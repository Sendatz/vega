import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { tryCommitAllLooseSync } from './core/git.js';
import { economicsSamplesPath } from './core/economics-store.js';
import { defaultVerdictLedgerPath, loadVerdictLedger } from './core/verdict-ledger.js';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';
import type { RepoFixture } from './work-cli.test.fixture.js';

function commitAdmission(fx: RepoFixture, worktree: string, value: string): string {
  writeFileSync(join(worktree, 'app.js'), `export const admission = '${value}';\n`);
  const fast = tryCommitAllLooseSync(worktree, { message: `set admission ${value}` });
  if (fast !== undefined) return fast;
  fx.git(worktree, 'add', 'app.js');
  fx.git(worktree, 'commit', '-m', `set admission ${value}`);
  return fx.git(worktree, 'rev-parse', 'HEAD');
}

function storeBytes(fx: RepoFixture) {
  const evidenceDir = fx.stateDir();
  const ledgerPath = defaultVerdictLedgerPath({ evidenceDir });
  const workPath = defaultWorkStorePath(evidenceDir);
  const economicsPath = economicsSamplesPath(fx.cacheDir, basename(dirname(evidenceDir)));
  for (const path of [ledgerPath, workPath, economicsPath]) assert.ok(existsSync(path), `missing ${path}`);
  return {
    ledger: readFileSync(ledgerPath),
    work: readFileSync(workPath),
    economics: readFileSync(economicsPath),
  };
}

test('identical rejected content is refused before ledger, work, or economics writes', async (t) => {
  const fx = makeFixture(t, { 'app.js': "export const admission = 'initial';\n" });
  const { env } = fx;
  const add = await fx.run(['task', 'add', 'Admit verified work', '--change', '--owner', 'builder'], { env });
  assert.equal(add.code, 0, add.stderr);
  const reproduced = await fx.run([
    'task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '--test-reporter=tap',
    '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import test from 'node:test';
      test('app.js exports a legal admission value', async () => {
        const { admission } = await import('./app.js');
        assert.ok(['initial', 'rejected', 'admitted'].includes(admission), String(admission));
      });
    `,
  ], { env });
  assert.equal(reproduced.code, 0, `${reproduced.stdout}\n${reproduced.stderr}`);

  const initialStore = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
    readonly items: readonly { readonly binding: { readonly worktreeRoot: string } }[];
  };
  const worktree = initialStore.items[0]?.binding.worktreeRoot;
  assert.ok(worktree);

  const rejectedHead = commitAdmission(fx, worktree, 'rejected');
  const firstChecks = await fx.run(['task', 'run-checks', 'task-1'], { env });
  assert.equal(firstChecks.code, 0, `${firstChecks.stdout}\n${firstChecks.stderr}`);
  const failed = await fx.run([
    'task', 'record-review', 'task-1', '--fail', '--by', 'reviewer',
    '--evidence', 'exercised rejection path', '--summary', 'admission literal is unsafe',
  ], { env });
  assert.equal(failed.code, 0, failed.stderr);
  const failedLedger = await loadVerdictLedger(defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }));
  const failureRecord = failedLedger.find((entry) => entry.prRef === 'work:task-1');
  assert.ok(failureRecord);
  assert.match(failureRecord.deltaFingerprint ?? '', /^v2:[0-9a-f]{64}$/);
  const failedWork = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
    readonly items: readonly {
      readonly history: readonly {
        readonly rejectedChange?: { readonly headSha: string; readonly treeSha: string; readonly deltaFingerprint: string };
      }[];
    }[];
  };
  const rejection = failedWork.items[0]?.history.at(-1)?.rejectedChange;
  assert.equal(rejection?.deltaFingerprint, failureRecord.deltaFingerprint);
  assert.equal(rejection?.headSha, rejectedHead);
  assert.equal(rejection?.treeSha, fx.git(worktree, 'rev-parse', 'HEAD^{tree}'));

  const secondChecks = await fx.run(['task', 'run-checks', 'task-1'], { env });
  assert.equal(secondChecks.code, 0, `${secondChecks.stdout}\n${secondChecks.stderr}`);
  const before = storeBytes(fx);
  const repeated = await fx.run([
    'work', 'verdict', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'same content appears fixed',
  ], { env });
  assert.notEqual(repeated.code, 0, repeated.stdout);
  assert.match(repeated.stderr, /This change was already rejected\. Modify the change and run checks again\./);
  assert.equal(repeated.stderr.includes('Review recorded in ledger'), false);
  assert.deepEqual(storeBytes(fx), before);

  const freshHead = commitAdmission(fx, worktree, 'admitted');
  assert.notEqual(freshHead, rejectedHead);
  const freshChecks = await fx.run(['task', 'run-checks', 'task-1'], { env });
  assert.equal(freshChecks.code, 0, `${freshChecks.stdout}\n${freshChecks.stderr}`);
  const passed = await fx.run([
    'work', 'verdict', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'changed literal verified', '--json',
  ], { env });
  assert.equal(passed.code, 0, passed.stderr);
  const payload = JSON.parse(passed.stdout) as {
    readonly item: {
      readonly stage: string;
      readonly verdict: { readonly recordedAt: string; readonly headSha: string };
    };
    readonly verdict: {
      readonly decision: string;
      readonly recordedAt: string;
      readonly headSha: string;
      readonly deltaFingerprint?: string;
    };
  };
  assert.equal(payload.item.stage, 'review-passed');
  assert.equal(payload.item.verdict.recordedAt, payload.verdict.recordedAt);
  assert.equal(payload.item.verdict.headSha, freshHead);
  assert.equal(payload.verdict.headSha, freshHead);
  assert.ok(payload.verdict.deltaFingerprint);

  const ledger = await loadVerdictLedger(defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }));
  const record = ledger.find((entry) => entry.prRef === 'work:task-1');
  assert.ok(record);
  assert.equal(record.decision, 'pass');
  assert.equal(record.headSha, freshHead);
});
