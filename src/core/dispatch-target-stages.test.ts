import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { applyGate, applyVerdict, createWork } from './work.js';
import { verifyDispatchTarget } from './dispatch-target.js';
import type { DispatchRequest } from './dispatch-state.js';
import type { WorkItem } from '../types.js';
import { copyDirSync, resolveCacheRoot } from './cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from './git.js';
import { withAmbientEnv } from './signing-env.js';

const time = '2026-12-15T00:00:00.000Z';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

function gitFast(cwd: string, args: readonly string[]): string {
  const out = tryExecGitSyncInProcess(cwd, args, isolatedGitEnv);
  if (out === undefined) throw new Error(`Expected in-process git support for: git ${args.join(' ')}`);
  return out;
}

let cachedDispatchTemplate: {
  readonly repo: string;
  readonly target: string;
  readonly head: string;
} | undefined;

function ensureDispatchTemplate() {
  if (cachedDispatchTemplate === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-dispatch-stages-tpl-')));
    process.once('exit', () => {
      try {
        rmSync(tplRoot, { recursive: true, force: true });
      } catch {}
    });
    const repo = join(tplRoot, 'repo');
    const target = join(tplRoot, 'task-worktree');
    mkdirSync(repo);
    gitFast(repo, ['init', '-q', '-b', 'work']);
    gitFast(repo, ['config', 'user.name', 'Fixture']);
    gitFast(repo, ['config', 'user.email', 'fixture@example.test']);
    gitFast(repo, ['config', 'commit.gpgSign', 'false']);
    gitFast(repo, ['config', 'core.hooksPath', '/dev/null']);
    const head = withAmbientEnv(isolatedGitEnv, () =>
      tryCommitAllLooseSync(repo, { message: 'base', allowEmpty: true }));
    if (head === undefined) throw new Error('Expected loose empty commit');
    gitFast(repo, ['worktree', 'add', '-qb', 'task-work', target]);
    cachedDispatchTemplate = { repo, target, head };
  }
  return cachedDispatchTemplate;
}

function verify(repoRoot: string, storePath: string, request: DispatchRequest): Promise<void> {
  return withAmbientEnv(isolatedGitEnv, () => verifyDispatchTarget(repoRoot, storePath, request));
}

async function saveStore(storePath: string, items: readonly unknown[]): Promise<void> {
  await writeFile(storePath, JSON.stringify({ version: 1, updatedAt: time, nextSeq: 2, items }));
}

async function fixture(t: TestContext) {
  const tpl = ensureDispatchTemplate();
  const cacheRoot = resolveCacheRoot();
  await mkdir(cacheRoot, { recursive: true });
  const root = await realpath(await mkdtemp(join(cacheRoot, 'dispatch-target-stages-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'repo');
  const targetRoot = join(root, 'task-worktree');
  const storePath = join(root, 'store.json');
  copyDirSync(tpl.repo, repoRoot);
  copyDirSync(tpl.target, targetRoot);
  await writeFile(join(repoRoot, '.git', 'worktrees', 'task-worktree', 'gitdir'), `${join(targetRoot, '.git')}\n`);
  await writeFile(join(targetRoot, '.git'), `gitdir: ${join(repoRoot, '.git', 'worktrees', 'task-worktree')}\n`);
  const head = tpl.head;
  const item = createWork({
    title: 'dispatch target', kind: 'change', ownerId: 'builder',
    binding: { ownership: 'external', worktreeRoot: targetRoot, branch: 'task-work', baseRef: 'HEAD', baseSha: head },
  }, 'task-1', time);
  await saveStore(storePath, [item]);
  const request: DispatchRequest = {
    requestId: 'request-1', taskId: 'task-1', stage: 'implement', observedHead: head,
    expiresAt: Date.now() + 60_000, status: 'reserved',
  };
  return { root, repoRoot, targetRoot, storePath, head, request };
}

test('rejects stale review evidence, queued landings, and a mismatched registered worktree', async (t) => {
  const fx = await fixture(t);
  const { items } = JSON.parse(await readFile(fx.storePath, 'utf8')) as { readonly items: WorkItem[] };
  const created = items.find((item) => item.id === 'task-1' && item.stage === 'created' && item.kind === 'change');
  assert.ok(created);
  const createdChange = created as Extract<WorkItem, { readonly stage: 'created'; readonly kind: 'change' }>;
  const gate = { headSha: fx.head, treeSha: fx.head, baseSha: fx.head, policyHash: 'policy', summary: 'passed', checks: [], ranAt: time };
  const checksPassed = applyGate({ ...createdChange, stage: 'in-progress' as const }, { passed: true, proof: gate }, time);
  const reviewPassed = { ...applyVerdict(checksPassed, {
    decision: 'pass', prRef: 'https://example.test/pull/1', verifierId: 'reviewer', headSha: fx.head,
    patchId: 'patch', recordedAt: time,
  }, time), pr: 1 } as Extract<WorkItem, { readonly stage: 'review-passed' }>;
  await saveStore(fx.storePath, [checksPassed]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, { ...fx.request, stage: 'review', observedHead: '1'.repeat(40) }));
  await saveStore(fx.storePath, [{ ...reviewPassed, verdict: { ...reviewPassed.verdict, headSha: '1'.repeat(40) } }]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, { ...fx.request, stage: 'land' }));
  await saveStore(fx.storePath, [{ ...reviewPassed, landingPending: { status: 'queued', at: time } }]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, { ...fx.request, stage: 'land' }));
  await saveStore(fx.storePath, [{ ...reviewPassed, pr: 0 }]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, { ...fx.request, stage: 'land' }));
  await saveStore(fx.storePath, [{ ...reviewPassed, verdict: { ...reviewPassed.verdict, verifierId: reviewPassed.ownerId } }]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, { ...fx.request, stage: 'land' }));
  await saveStore(fx.storePath, [{ ...createdChange, binding: { ...createdChange.binding, worktreeRoot: join(fx.root, 'other') } }]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
});

test('land dispatch requires a non-empty reviewer distinct from the owner after trimming', async (t) => {
  const fx = await fixture(t);
  const { items } = JSON.parse(await readFile(fx.storePath, 'utf8')) as { readonly items: WorkItem[] };
  const created = items.find((item) => item.kind === 'change' && item.stage === 'created');
  assert.ok(created);
  const gate = { headSha: fx.head, treeSha: fx.head, baseSha: fx.head, policyHash: 'policy', summary: 'passed', checks: [], ranAt: time };
  const checksPassed = applyGate({ ...created, stage: 'in-progress' as const }, { passed: true, proof: gate }, time);
  const reviewPassed = { ...applyVerdict(checksPassed, {
    decision: 'pass', prRef: 'https://example.test/pull/1', verifierId: 'reviewer', headSha: fx.head,
    patchId: 'patch', recordedAt: time,
  }, time), pr: 1 } as Extract<WorkItem, { readonly stage: 'review-passed' }>;
  const request = { ...fx.request, stage: 'land' as const };
  const accepted = [
    { ...reviewPassed, verdict: { ...reviewPassed.verdict, verifierId: 'reviewer' } },
    { ...reviewPassed, verdict: { ...reviewPassed.verdict, verifierId: ' reviewer ' } },
  ];
  for (const item of accepted) {
    await saveStore(fx.storePath, [item]);
    await verify(fx.repoRoot, fx.storePath, request);
  }
  const rejected = [
    { ...reviewPassed, verdict: { ...reviewPassed.verdict, verifierId: 'builder' } },
    { ...reviewPassed, verdict: { ...reviewPassed.verdict, verifierId: ' builder ' } },
    { ...reviewPassed, ownerId: ' builder ', verdict: { ...reviewPassed.verdict, verifierId: 'builder' } },
    { ...reviewPassed, ownerId: 'builder', verdict: { ...reviewPassed.verdict, verifierId: '' } },
    { ...reviewPassed, ownerId: '   ', verdict: { ...reviewPassed.verdict, verifierId: 'reviewer' } },
    { ...reviewPassed, ownerId: 'builder', verdict: { ...reviewPassed.verdict, verifierId: '   ' } },
  ];
  for (const item of rejected) {
    await saveStore(fx.storePath, [item]);
    await assert.rejects(verify(fx.repoRoot, fx.storePath, request));
  }
});

test('rejects relative roots and stores and a symlink alias for the registered worktree', async (t) => {
  const fx = await fixture(t);
  await assert.rejects(verify('.', fx.storePath, fx.request));
  await assert.rejects(verify(fx.repoRoot, 'store.json', fx.request));
  const { items } = JSON.parse(await readFile(fx.storePath, 'utf8')) as { readonly items: WorkItem[] };
  const item = items[0];
  assert.ok(item);
  await saveStore(fx.storePath, [{ ...item, binding: { ...item.binding, worktreeRoot: 'task-worktree' } }]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
  const movedRoot = join(fx.root, 'moved-task-worktree');
  await rename(fx.targetRoot, movedRoot);
  await symlink(movedRoot, fx.targetRoot);
  await saveStore(fx.storePath, [item]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
});

test('uses the full symbolic branch ref and refuses HEAD attached to a tag', async (t) => {
  const fx = await fixture(t);
  await mkdir(join(fx.repoRoot, '.git', 'refs', 'tags'), { recursive: true });
  await writeFile(join(fx.repoRoot, '.git', 'refs', 'tags', 'task-work'), `${fx.head}\n`);
  await verify(fx.repoRoot, fx.storePath, fx.request);
  await writeFile(join(fx.repoRoot, '.git', 'worktrees', 'task-worktree', 'HEAD'), 'ref: refs/tags/task-work\n');
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
});
