import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { TestContext } from 'node:test';
import { resolveCacheRoot } from './core/cache.js';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';
import type { RepoFixture } from './work-cli.test.fixture.js';

export const PR = 73;
const REJECTED = /already rejected/;

type StoreSnapshot = {
  items: {
    id: string;
    pr?: number;
    stage: string;
    binding: { worktreeRoot: string; branch: string };
    history: { note?: string }[];
  }[];
};

type StatusPayload = {
  items: { id: string; stage: string }[];
  observed: Record<string, { verdictValid?: { valid: boolean; reason?: string } }>;
};

function storePath(fx: RepoFixture): string {
  return defaultWorkStorePath(fx.stateDir());
}

function readStore(fx: RepoFixture): StoreSnapshot {
  return JSON.parse(readFileSync(storePath(fx), 'utf8')) as StoreSnapshot;
}

function commitCandidate(fx: RepoFixture, worktree: string): string {
  writeFileSync(join(worktree, 'app.js'), "export const admission = 'candidate';\n");
  fx.git(worktree, 'add', 'app.js');
  fx.git(worktree, 'commit', '-m', 'set admission candidate');
  return fx.git(worktree, 'rev-parse', 'HEAD');
}

let sharedGhDir: string | undefined;
let sharedGhScript: string | undefined;

function ensureSharedGhScript(): string {
  if (sharedGhScript !== undefined) return sharedGhScript;
  mkdirSync(resolveCacheRoot(), { recursive: true });
  sharedGhDir = mkdtempSync(join(resolveCacheRoot(), 'svega-review-observe-gh-'));
  process.once('exit', () => {
    if (sharedGhDir !== undefined) rmSync(sharedGhDir, { recursive: true, force: true });
  });
  sharedGhScript = join(sharedGhDir, 'gh-shim');
  writeFileSync(sharedGhScript, `#!/bin/sh
if [ "$1" = pr ] && [ "$2" = view ] && [ -n "$FAKE_GH_PR" ] && { [ "$3" = "$FAKE_GH_BRANCH" ] || [ "$3" = "$FAKE_GH_PR" ]; }; then
  printf '{"number":%s,"state":"OPEN","headRefOid":"%s","statusCheckRollup":[]}' "$FAKE_GH_PR" "$FAKE_GH_SHA"
  exit 0
fi
echo 'no pull requests found' >&2
exit 1
`, { mode: 0o755 });
  return sharedGhScript;
}

function ghEnv(fx: RepoFixture, branch: string, headSha: string, discoveredPr?: number): NodeJS.ProcessEnv {
  const bin = join(fx.root, 'gh-bin');
  mkdirSync(bin, { recursive: true });
  symlinkSync(ensureSharedGhScript(), join(bin, 'gh'));
  return {
    ...fx.env,
    PATH: `${bin}${delimiter}${fx.env.PATH ?? ''}`,
    FAKE_GH_BRANCH: branch,
    FAKE_GH_SHA: headSha,
    ...(discoveredPr === undefined ? {} : { FAKE_GH_PR: String(discoveredPr) }),
  };
}

async function runJson<T>(fx: RepoFixture, args: readonly string[], env: NodeJS.ProcessEnv, code = 0): Promise<T> {
  const result = await fx.run([...args, '--json'], { env });
  assert.equal(result.code, code, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout) as T;
}

async function prepareApprovedTask(t: TestContext, rejectionOrder: 'before' | 'after') {
  const fx = makeFixture(t, { 'app.js': "export const admission = 'initial';\n" });
  const add = await fx.run(['task', 'add', 'Admit verified work', '--change', '--owner', 'builder']);
  assert.equal(add.code, 0, add.stderr);
  const item = readStore(fx).items[0];
  assert.ok(item);
  const { worktreeRoot: worktree, branch } = item.binding;
  const reproduced = await fx.run([
    'task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '--test-reporter=tap',
    '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import test from 'node:test';
      test('app.js exports a legal admission value', async () => {
        const { admission } = await import('./app.js');
        assert.ok(['initial', 'candidate'].includes(admission), String(admission));
      });
    `,
  ]);
  assert.equal(reproduced.code, 0, `${reproduced.stdout}\n${reproduced.stderr}`);
  const headSha = commitCandidate(fx, worktree);

  const reject = async () => {
    const result = await fx.run([
      'pr', 'record-review', '--pr', String(PR), '--owner', 'builder', '--verifier', 'reviewer',
      '--decision', 'fail', '--summary', 'candidate is unsafe', '--evidence', 'observed the candidate behavior',
    ], { cwd: worktree });
    assert.equal(result.code, 0, result.stderr);
  };
  const approve = async () => {
    const checks = await fx.run(['task', 'run-checks', 'task-1']);
    assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
    const review = await fx.run([
      'task', 'record-review', 'task-1', '--pass', '--by', 'reviewer',
      '--evidence', 'observed the candidate behavior', '--summary', 'candidate behavior is correct',
    ]);
    assert.equal(review.code, 0, review.stderr);
  };
  if (rejectionOrder === 'before') {
    await reject();
    await approve();
  } else {
    await approve();
    await reject();
  }

  const otherPr = await fx.run([
    'pr', 'record-review', '--pr', '74', '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', 'separate review remains valid', '--evidence', 'observed the candidate behavior',
  ], { cwd: worktree });
  assert.equal(otherPr.code, 0, otherPr.stderr);
  return { fx, worktree, branch, headSha };
}

async function assertRevoked(fx: RepoFixture, worktree: string, firstCommand: 'task' | 'work', env: NodeJS.ProcessEnv): Promise<void> {
  const status = await runJson<StatusPayload>(fx, [firstCommand, 'status'], env);
  assert.equal(status.items.find(({ id }) => id === 'task-1')?.stage, 'in-progress');
  assert.match(status.observed['task-1']?.verdictValid?.reason ?? '', REJECTED);
  const stored = readStore(fx).items[0];
  assert.equal(stored?.stage, 'in-progress');
  assert.match(stored?.history.at(-1)?.note ?? '', REJECTED);

  const next = await runJson<{ id: string; stage: string; action: string; command?: string }[]>(fx, ['task', 'next'], env);
  const action = next.find(({ id }) => id === 'task-1');
  assert.equal(action?.stage, 'in-progress');
  assert.doesNotMatch(`${action?.action ?? ''} ${action?.command ?? ''}`, /task merge|check-merge/);

  for (const command of ['task', 'work'] as const) {
    for (const actionName of ['check-merge', 'merge'] as const) {
      const result = await fx.run([command, actionName, 'task-1'], { env });
      assert.equal(result.code, 1, `${command} ${actionName}\n${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /in stage in-progress/);
    }
  }

  const otherResult = await fx.run(['pr', 'check-review', '--pr', '74', '--json'], { cwd: worktree, env });
  assert.equal(otherResult.code, 0, `${otherResult.stdout}\n${otherResult.stderr}`);
  assert.equal((JSON.parse(otherResult.stdout) as { valid: boolean }).valid, true);
}

export async function runObserveRejectionCase(
  t: TestContext,
  rejectionOrder: 'before' | 'after',
  linkMode: 'persisted' | 'discovered',
): Promise<void> {
  const { fx, worktree, branch, headSha } = await prepareApprovedTask(t, rejectionOrder);
  if (linkMode === 'persisted') {
    const snapshot = readStore(fx);
    const item = snapshot.items[0];
    assert.ok(item);
    item.pr = PR;
    writeFileSync(storePath(fx), JSON.stringify(snapshot, null, 2));
  }
  const env = ghEnv(fx, branch, headSha, linkMode === 'discovered' ? PR : undefined);
  const firstCommand = (rejectionOrder === 'before') === (linkMode === 'persisted') ? 'task' : 'work';
  await assertRevoked(fx, worktree, firstCommand, env);
}
