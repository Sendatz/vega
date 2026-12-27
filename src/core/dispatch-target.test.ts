import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { applyGate, applyRepro, applyVerdict, createWork } from './work.js';
import { verifyDispatchTarget } from './dispatch-target.js';
import type { DispatchRequest } from './dispatch-state.js';
import type { WorkItem } from '../types.js';
import { copyDirSync, resolveCacheRoot } from './cache.js';
import { tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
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

function writeLooseUnrelatedCommit(repoRoot: string): string {
  const emptyTree = Buffer.from('tree 0\0', 'utf8');
  const treeOid = createHash('sha1').update(emptyTree).digest('hex');
  const treeDir = join(repoRoot, '.git', 'objects', treeOid.slice(0, 2));
  mkdirSync(treeDir, { recursive: true });
  writeFileSync(join(treeDir, treeOid.slice(2)), deflateSync(emptyTree));
  const stamp = 'Fixture <fixture@example.test> 1700000000 +0000';
  const body = Buffer.from(`tree ${treeOid}\nauthor ${stamp}\ncommitter ${stamp}\n\nunrelated\n`, 'utf8');
  const raw = Buffer.concat([Buffer.from(`commit ${body.length}\0`, 'utf8'), body]);
  const oid = createHash('sha1').update(raw).digest('hex');
  const dir = join(repoRoot, '.git', 'objects', oid.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, oid.slice(2)), deflateSync(raw));
  return oid;
}

let cachedDispatchTemplate: {
  readonly repo: string;
  readonly target: string;
  readonly head: string;
  readonly unrelated: string;
} | undefined;

function ensureDispatchTemplate() {
  if (cachedDispatchTemplate === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-dispatch-tpl-')));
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
    const unrelated = writeLooseUnrelatedCommit(repo);
    gitFast(repo, ['worktree', 'add', '-qb', 'task-work', target]);
    cachedDispatchTemplate = { repo, target, head, unrelated };
  }
  return cachedDispatchTemplate;
}

function verify(repoRoot: string, storePath: string, request: DispatchRequest): Promise<void> {
  return withAmbientEnv(isolatedGitEnv, () => verifyDispatchTarget(repoRoot, storePath, request));
}

async function fixture(t: TestContext) {
  const tpl = ensureDispatchTemplate();
  const cacheRoot = resolveCacheRoot();
  await mkdir(cacheRoot, { recursive: true });
  const root = await realpath(await mkdtemp(join(cacheRoot, 'dispatch-target-test-')));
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
  return { root, repoRoot, targetRoot, storePath, head, unrelated: tpl.unrelated, request };
}

async function saveStore(storePath: string, items: readonly unknown[]): Promise<void> {
  await writeFile(storePath, JSON.stringify({ version: 1, updatedAt: time, nextSeq: 2, items }));
}

test('accepts a clean exact Git target for a reserved or issued request', async (t) => {
  const fx = await fixture(t);
  await verify(fx.repoRoot, fx.storePath, fx.request);
  await verify(fx.repoRoot, fx.storePath, { ...fx.request, status: 'issued' });
});

test('rejects a changed head, wrong repository, wrong branch, detached or dirty target', async (t) => {
  const fx = await fixture(t);
  gitFast(fx.targetRoot, ['commit', '-qm', 'advance', '--allow-empty']);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
  await writeFile(join(fx.repoRoot, '.git', 'refs', 'heads', 'task-work'), `${fx.head}\n`);
  const { items } = JSON.parse(await readFile(fx.storePath, 'utf8')) as { readonly items: WorkItem[] };
  const [item] = items;
  assert.ok(item);
  await saveStore(fx.storePath, [{ ...item, binding: { ...item.binding, baseSha: fx.unrelated } }]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
  await saveStore(fx.storePath, [item]);
  await assert.rejects(verify(join(fx.root, 'missing'), fx.storePath, fx.request));
  const otherRepo = join(fx.root, 'other-repo');
  await mkdir(otherRepo);
  gitFast(otherRepo, ['init', '-q', '-b', 'work']);
  gitFast(otherRepo, ['config', 'user.name', 'Fixture']);
  gitFast(otherRepo, ['config', 'user.email', 'fixture@example.test']);
  gitFast(otherRepo, ['config', 'commit.gpgSign', 'false']);
  gitFast(otherRepo, ['config', 'core.hooksPath', '/dev/null']);
  gitFast(otherRepo, ['commit', '-qm', 'other', '--allow-empty']);
  await assert.rejects(verify(otherRepo, fx.storePath, fx.request));
  const subdir = join(fx.targetRoot, 'nested');
  await mkdir(subdir);
  await assert.rejects(verify(subdir, fx.storePath, fx.request));
  gitFast(fx.targetRoot, ['checkout', '-qb', 'wrong']);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
  gitFast(fx.targetRoot, ['checkout', '--detach', fx.head]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
  gitFast(fx.targetRoot, ['checkout', 'task-work']);
  await writeFile(join(fx.targetRoot, 'untracked'), 'dirty');
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
});

test('rejects missing, duplicate, actively claimed, terminal and malformed task targets', async (t) => {
  const fx = await fixture(t);
  const { items } = JSON.parse(await readFile(fx.storePath, 'utf8')) as { readonly items: WorkItem[] };
  const item = items[0];
  assert.ok(item);
  await saveStore(fx.storePath, []);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
  await saveStore(fx.storePath, [item, item]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
  await saveStore(fx.storePath, [{ ...(item as object), activeRun: { kind: 'gate', pid: 1, token: 'token', startedAt: time } }]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
  await saveStore(fx.storePath, [{ ...(item as object), stage: 'stopped', stoppedFrom: 'created', stop: { reason: 'user-requested-stop', note: '', at: time } }]);
  await assert.rejects(verify(fx.repoRoot, fx.storePath, fx.request));
  await assert.rejects(verify(fx.repoRoot, fx.storePath, { ...fx.request, stage: 'unknown' as DispatchRequest['stage'] }));
  await assert.rejects(verify(fx.repoRoot, fx.storePath, { ...fx.request, status: 'unknown' }));
});

test('rejects a full check while another live gate holds the slot', async (t) => {
  const fx = await fixture(t);
  const { items } = JSON.parse(await readFile(fx.storePath, 'utf8')) as { readonly items: WorkItem[] };
  const [item] = items;
  assert.ok(item);
  const other = createWork({ title: 'other gate', kind: 'change', ownerId: 'builder', binding: item.binding }, 'task-2', time);
  const activeRun = { kind: 'gate', pid: process.pid, token: 'token', startedAt: time } as const;
  const statuses = ['reserved', 'issued'] as const;
  await saveStore(fx.storePath, [item, { ...other, activeRun }]);
  for (const status of statuses) {
    await verify(fx.repoRoot, fx.storePath, { ...fx.request, status });
    await assert.rejects(verify(fx.repoRoot, fx.storePath, { ...fx.request, status, stage: 'full-check' }), {
      message: 'Dispatch target verification failed: full-check capacity is in use by task-2; retry after the active gate finishes',
    });
  }
  const permitted = [
    other,
    { ...other, activeRun: { ...activeRun, kind: 'repro' } },
    { ...other, activeRun, stage: 'stopped', stoppedFrom: 'created', stop: { reason: 'user-requested-stop', note: '', at: time } },
  ];
  for (const second of permitted) {
    await saveStore(fx.storePath, [item, second]);
    for (const status of statuses) await verify(fx.repoRoot, fx.storePath, { ...fx.request, status, stage: 'full-check' });
  }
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
    await verify(fx.repoRoot, fx.storePath, { ...fx.request, taskId, stage });
  }
});

