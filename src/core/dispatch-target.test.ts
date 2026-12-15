import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { applyGate, applyRepro, applyVerdict, createWork } from './work.js';
import { verifyDispatchTarget } from './dispatch-target.js';
import type { DispatchRequest } from './dispatch-state.js';
import type { WorkItem } from '../types.js';
import { execGit } from './git.js';
import { resolveCacheRoot } from './cache.js';

const time = '2026-12-15T00:00:00.000Z';

async function fixture(t: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await mkdir(cacheRoot, { recursive: true });
  const root = await realpath(await mkdtemp(join(cacheRoot, 'dispatch-target-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'repo');
  const targetRoot = join(root, 'task-worktree');
  const storePath = join(root, 'store.json');
  await mkdir(repoRoot);
  await execGit(repoRoot, ['init', '-q', '-b', 'work']);
  await execGit(repoRoot, ['config', 'user.name', 'Fixture']);
  await execGit(repoRoot, ['config', 'user.email', 'fixture@example.test']);
  await execGit(repoRoot, ['commit', '-qm', 'base', '--allow-empty']);
  const head = (await execGit(repoRoot, ['rev-parse', 'HEAD'])).trim();
  await execGit(repoRoot, ['worktree', 'add', '-qb', 'task-work', targetRoot]);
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

async function saveStore(storePath: string, items: readonly unknown[]): Promise<void> {
  await writeFile(storePath, JSON.stringify({ version: 1, updatedAt: time, nextSeq: 2, items }));
}

test('accepts a clean exact Git target for a reserved or issued request', async (t) => {
  const fx = await fixture(t);
  await verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request);
  await verifyDispatchTarget(fx.repoRoot, fx.storePath, { ...fx.request, status: 'issued' });
});

test('rejects a changed head, wrong repository, wrong branch, detached or dirty target', async (t) => {
  const fx = await fixture(t);
  await execGit(fx.targetRoot, ['commit', '-qm', 'advance', '--allow-empty']);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
  await execGit(fx.targetRoot, ['reset', '--hard', fx.head]);
  const { items } = JSON.parse(await readFile(fx.storePath, 'utf8')) as { readonly items: WorkItem[] };
  const [item] = items;
  assert.ok(item);
  await saveStore(fx.storePath, [{ ...item, binding: { ...item.binding, baseSha: '1'.repeat(40) } }]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
  await saveStore(fx.storePath, [item]);
  await assert.rejects(verifyDispatchTarget(join(fx.root, 'missing'), fx.storePath, fx.request));
  const otherRepo = join(fx.root, 'other-repo');
  await mkdir(otherRepo);
  await execGit(otherRepo, ['init', '-q', '-b', 'work']);
  await execGit(otherRepo, ['config', 'user.name', 'Fixture']);
  await execGit(otherRepo, ['config', 'user.email', 'fixture@example.test']);
  await execGit(otherRepo, ['commit', '-qm', 'other', '--allow-empty']);
  await assert.rejects(verifyDispatchTarget(otherRepo, fx.storePath, fx.request));
  const subdir = join(fx.targetRoot, 'nested');
  await mkdir(subdir);
  await assert.rejects(verifyDispatchTarget(subdir, fx.storePath, fx.request));
  await execGit(fx.targetRoot, ['checkout', '-qb', 'wrong']);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
  await execGit(fx.targetRoot, ['checkout', '--detach', fx.head]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
  await execGit(fx.targetRoot, ['checkout', 'task-work']);
  await writeFile(join(fx.targetRoot, 'untracked'), 'dirty');
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
});

test('rejects missing, duplicate, actively claimed, terminal and malformed task targets', async (t) => {
  const fx = await fixture(t);
  const { items } = JSON.parse(await readFile(fx.storePath, 'utf8')) as { readonly items: WorkItem[] };
  const item = items[0];
  assert.ok(item);
  await saveStore(fx.storePath, []);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
  await saveStore(fx.storePath, [item, item]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
  await saveStore(fx.storePath, [{ ...(item as object), activeRun: { kind: 'gate', pid: 1, token: 'token', startedAt: time } }]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
  await saveStore(fx.storePath, [{ ...(item as object), stage: 'stopped', stoppedFrom: 'created', stop: { reason: 'user-requested-stop', note: '', at: time } }]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, { ...fx.request, stage: 'unknown' as DispatchRequest['stage'] }));
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, { ...fx.request, status: 'unknown' }));
});

test('accepts the allowed builder, check, and review stages', async (t) => {
  const fx = await fixture(t);
  const { items } = JSON.parse(await readFile(fx.storePath, 'utf8')) as { readonly items: import('../types.js').WorkItem[] };
  const created = items.find((item) => item.id === 'task-1' && item.stage === 'created' && item.kind === 'change');
  assert.ok(created);
  const createdChange = created as Extract<import('../types.js').WorkItem, { readonly stage: 'created'; readonly kind: 'change' }>;
  const changeInProgress = { ...createdChange, stage: 'in-progress' as const };
  const reproItem = createWork({
    title: 'dispatch bug', kind: 'bug', ownerId: 'builder',
    binding: createdChange.binding,
  }, 'task-2', time);
  const baseResult = applyRepro(reproItem, {
    command: ['test'], exitCode: 1, stdoutDigest: 'out', stderrDigest: 'err', baseSha: fx.head,
    isolated: true, durationMs: 1, timedOut: false,
  }, false, time);
  const gate = {
    headSha: fx.head, treeSha: fx.head, baseSha: fx.head, policyHash: 'policy', summary: 'passed',
    checks: [], ranAt: time,
  };
  const checksPassed = applyGate(changeInProgress, { passed: true, proof: gate }, time);
  const reviewPassed = { ...applyVerdict(checksPassed, {
    decision: 'pass', prRef: 'https://example.test/pull/1', verifierId: 'reviewer', headSha: fx.head,
    patchId: 'patch', recordedAt: time,
  }, time), pr: 1 } as Extract<import('../types.js').WorkItem, { readonly stage: 'review-passed' }>;
  const allowed = [
    ['task-1', createdChange, 'design'], ['task-1', createdChange, 'implement'],
    ['task-1', changeInProgress, 'implement'], ['task-1', changeInProgress, 'full-check'],
    ['task-2', baseResult, 'implement'], ['task-2', baseResult, 'full-check'],
    ['task-1', checksPassed, 'review'], ['task-1', reviewPassed, 'land'],
  ] as const;
  for (const [taskId, item, stage] of allowed) {
    await saveStore(fx.storePath, [item]);
    await verifyDispatchTarget(fx.repoRoot, fx.storePath, { ...fx.request, taskId, stage });
  }
});

test('rejects stale review evidence, queued landings, and a mismatched registered worktree', async (t) => {
  const fx = await fixture(t);
  const { items } = JSON.parse(await readFile(fx.storePath, 'utf8')) as { readonly items: import('../types.js').WorkItem[] };
  const created = items.find((item) => item.id === 'task-1' && item.stage === 'created' && item.kind === 'change');
  assert.ok(created);
  const createdChange = created as Extract<import('../types.js').WorkItem, { readonly stage: 'created'; readonly kind: 'change' }>;
  const gate = { headSha: fx.head, treeSha: fx.head, baseSha: fx.head, policyHash: 'policy', summary: 'passed', checks: [], ranAt: time };
  const checksPassed = applyGate({ ...createdChange, stage: 'in-progress' as const }, { passed: true, proof: gate }, time);
  const reviewPassed = { ...applyVerdict(checksPassed, {
    decision: 'pass', prRef: 'https://example.test/pull/1', verifierId: 'reviewer', headSha: fx.head,
    patchId: 'patch', recordedAt: time,
  }, time), pr: 1 } as Extract<import('../types.js').WorkItem, { readonly stage: 'review-passed' }>;
  await saveStore(fx.storePath, [checksPassed]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, { ...fx.request, stage: 'review', observedHead: '1'.repeat(40) }));
  await saveStore(fx.storePath, [{ ...reviewPassed, verdict: { ...reviewPassed.verdict, headSha: '1'.repeat(40) } }]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, { ...fx.request, stage: 'land' }));
  await saveStore(fx.storePath, [{ ...reviewPassed, landingPending: { status: 'queued', at: time } }]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, { ...fx.request, stage: 'land' }));
  await saveStore(fx.storePath, [{ ...reviewPassed, pr: 0 }]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, { ...fx.request, stage: 'land' }));
  await saveStore(fx.storePath, [{ ...reviewPassed, verdict: { ...reviewPassed.verdict, verifierId: reviewPassed.ownerId } }]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, { ...fx.request, stage: 'land' }));
  await saveStore(fx.storePath, [{ ...createdChange, binding: { ...createdChange.binding, worktreeRoot: join(fx.root, 'other') } }]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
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
    await verifyDispatchTarget(fx.repoRoot, fx.storePath, request);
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
    await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, request));
  }
});

test('rejects relative roots and stores and a symlink alias for the registered worktree', async (t) => {
  const fx = await fixture(t);
  await assert.rejects(verifyDispatchTarget('.', fx.storePath, fx.request));
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, 'store.json', fx.request));
  const { items } = JSON.parse(await readFile(fx.storePath, 'utf8')) as { readonly items: WorkItem[] };
  const item = items[0];
  assert.ok(item);
  await saveStore(fx.storePath, [{ ...item, binding: { ...item.binding, worktreeRoot: 'task-worktree' } }]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
  const movedRoot = join(fx.root, 'moved-task-worktree');
  await rename(fx.targetRoot, movedRoot);
  await symlink(movedRoot, fx.targetRoot);
  await saveStore(fx.storePath, [item]);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
});

test('uses the full symbolic branch ref and refuses HEAD attached to a tag', async (t) => {
  const fx = await fixture(t);
  await execGit(fx.targetRoot, ['tag', 'task-work']);
  await verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request);
  await execGit(fx.targetRoot, ['symbolic-ref', 'HEAD', 'refs/tags/task-work']);
  await assert.rejects(verifyDispatchTarget(fx.repoRoot, fx.storePath, fx.request));
});
