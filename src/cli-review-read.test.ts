import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';
import type { RepoFixture } from './work-cli.test.fixture.js';

type WorkStoreSnapshot = {
  readonly items: {
    id: string;
    pr?: number;
    readonly binding: { readonly worktreeRoot: string };
  }[];
};

type ReadPayload = {
  readonly valid?: boolean;
  readonly carriedByPatchId?: boolean;
  readonly reason?: string;
  readonly action?: string;
  readonly reasons?: readonly string[];
  readonly impact?: { readonly action: string; readonly reasons: readonly string[] };
  readonly result?: { readonly status: string; readonly reason: string };
};

function readStore(path: string): WorkStoreSnapshot {
  return JSON.parse(readFileSync(path, 'utf8')) as WorkStoreSnapshot;
}

function commitAdmission(fx: RepoFixture, worktree: string, value: string): string {
  writeFileSync(join(worktree, 'app.js'), `export const admission = '${value}';\n`);
  fx.git(worktree, 'add', 'app.js');
  fx.git(worktree, 'commit', '-m', `set admission ${value}`);
  return fx.git(worktree, 'rev-parse', 'HEAD');
}

const shimRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-review-read-gh-')));
const shimPath = join(shimRoot, 'gh-shim.sh');
writeFileSync(shimPath, '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$SVEGA_TEST_GH_LOG"\nexit 1\n', { mode: 0o755 });
process.once('exit', () => rmSync(shimRoot, { recursive: true, force: true }));

function recordingGh(root: string): { readonly bin: string; readonly log: string } {
  const bin = join(root, 'review-read-bin');
  mkdirSync(bin, { recursive: true });
  symlinkSync(shimPath, join(bin, 'gh'));
  return { bin, log: join(root, 'gh-calls.log') };
}

async function runJson(
  fx: RepoFixture,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  code: number,
): Promise<ReadPayload> {
  const result = await fx.run([...args, '--json'], { cwd, env });
  assert.equal(result.code, code, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout) as ReadPayload;
}

test('late-linked rejected work invalidates standalone PR approvals without changing controls', async (t) => {
  const fx = makeFixture(t, { 'app.js': "export const admission = 'initial';\n" });
  const gh = recordingGh(fx.root);
  const env = { ...fx.env, PATH: `${gh.bin}${delimiter}${fx.env.PATH ?? ''}`, SVEGA_TEST_GH_LOG: gh.log };
  const add = await fx.run(['task', 'add', 'Admit verified work', '--change', '--owner', 'builder'], { env });
  assert.equal(add.code, 0, add.stderr);
  const reproduced = await fx.run([
    'task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '--test-reporter=tap',
    '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import test from 'node:test';
      test('app.js exports a legal admission value', async () => {
        const { admission } = await import('./app.js');
        assert.ok(['initial', 'rejected', 'corrected'].includes(admission), String(admission));
      });
    `,
  ], { env });
  assert.equal(reproduced.code, 0, `${reproduced.stdout}\n${reproduced.stderr}`);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const worktree = readStore(storePath).items[0]?.binding.worktreeRoot;
  assert.ok(worktree);

  const rejectedHead = commitAdmission(fx, worktree, 'rejected');
  const checks = await fx.run(['task', 'run-checks', 'task-1'], { env });
  assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
  for (const pr of ['73', '74']) {
    const approval = await fx.run([
      'verdict', 'record', '--pr', pr, '--owner', 'builder', '--verifier', 'reviewer',
      '--decision', 'pass', '--summary', 'observed the candidate behavior', '--evidence', 'exercised the CLI candidate',
    ], { cwd: worktree, env });
    assert.equal(approval.code, 0, approval.stderr);
  }
  const rejection = await fx.run([
    'task', 'record-review', 'task-1', '--fail', '--by', 'reviewer',
    '--evidence', 'observed the rejected behavior', '--summary', 'admission candidate is unsafe',
  ], { env });
  assert.equal(rejection.code, 0, rejection.stderr);

  const linked = readStore(storePath);
  const item = linked.items[0];
  assert.ok(item);
  item.pr = 73;
  writeFileSync(storePath, JSON.stringify(linked, null, 2));

  for (const args of [
    ['pr', 'check-review', '--pr', '73'],
    ['verdict', 'check', '--pr', '73'],
  ]) {
    const payload = await runJson(fx, args, worktree, env, 1);
    assert.equal(payload.valid, false);
    assert.equal(payload.carriedByPatchId, false);
    assert.match(payload.reason ?? '', /already rejected/);
  }

  for (const args of [
    ['pr', 'check-merge', '--pr', '73'],
    ['pr', 'check-merge', '--pr', '73', '--stacked'],
    ['land', 'check', '--pr', '73'],
  ]) {
    const payload = await runJson(fx, args, worktree, env, 1);
    assert.equal(payload.action, 'blocked-no-verdict');
    assert.match((payload.reasons ?? []).join(' '), /already rejected/);
  }

  for (const args of [
    ['pr', 'merge', '--pr', '73', '--dry-run'],
    ['land', 'merge', '--pr', '73', '--dry-run'],
  ]) {
    const payload = await runJson(fx, args, worktree, env, 1);
    assert.equal(payload.impact?.action, 'blocked-no-verdict');
    assert.equal(payload.result?.status, 'blocked');
    assert.match(payload.result?.reason ?? '', /already rejected/);
  }
  assert.equal(existsSync(gh.log), false, 'blocked reads must not call the PR host');

  const unlinked = await runJson(fx, ['pr', 'check-review', '--pr', '74'], worktree, env, 0);
  assert.equal(unlinked.valid, true);

  const correctedHead = commitAdmission(fx, worktree, 'corrected');
  assert.notEqual(correctedHead, rejectedHead);
  const correctedApproval = await fx.run([
    'verdict', 'record', '--pr', '73', '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', 'observed the corrected behavior', '--evidence', 'exercised the corrected CLI candidate',
  ], { cwd: worktree, env });
  assert.equal(correctedApproval.code, 0, correctedApproval.stderr);
  const corrected = await runJson(fx, ['pr', 'check-review', '--pr', '73'], worktree, env, 0);
  assert.equal(corrected.valid, true);
});
