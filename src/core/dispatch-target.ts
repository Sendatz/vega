import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { WorkItem } from '../types.js';
import { loadWorkStore } from './work.js';
import type { DispatchRequest } from './dispatch-state.js';
import { blockingGateDisplayIds } from './gate-admission.js';
import { execGit, gitWorktreeRoot, resolveLocalGitDirs, tryIsLooseCommitAncestor, tryIsWorktreeCleanAtHead, tryResolveLooseCommit, tryResolveSymbolicRef } from './git.js';

const TASK_ID = /^task-[1-9][0-9]*$/u;
const GIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const STAGES = ['design', 'implement', 'full-check', 'review', 'land'] as const;

function reject(reason: string): never {
  throw new Error(`Dispatch target verification failed: ${reason}`);
}

function isWellFormedRequest(request: DispatchRequest): boolean {
  return TASK_ID.test(request.taskId)
    && typeof request.requestId === 'string' && request.requestId.length > 0
    && request.requestId.trim() === request.requestId && !CONTROL.test(request.requestId)
    && STAGES.includes(request.stage)
    && GIT_OID.test(request.observedHead) && request.observedHead !== '0'.repeat(request.observedHead.length)
    && (request.status === 'reserved' || request.status === 'issued')
    && Number.isSafeInteger(request.expiresAt) && request.expiresAt > 0;
}

function stageAllowed(item: WorkItem, request: DispatchRequest): boolean {
  switch (request.stage) {
    case 'design':
      return item.stage === 'created';
    case 'implement':
      return item.stage === 'created' && item.kind === 'change'
        || item.stage === 'base-result-recorded' || item.stage === 'in-progress';
    case 'full-check':
      return item.stage === 'in-progress'
        || item.stage === 'created' && item.kind === 'change'
        || item.stage === 'base-result-recorded';
    case 'review':
      return item.stage === 'checks-passed' && item.gate.headSha === request.observedHead;
    case 'land':
      return item.stage === 'review-passed'
        && item.landingPending === undefined
        && typeof item.pr === 'number' && Number.isSafeInteger(item.pr) && item.pr > 0
        && item.gate.headSha === request.observedHead
        && item.verdict.headSha === request.observedHead
        && item.verdict.verifierId.trim().length > 0
        && item.ownerId.trim().length > 0
        && item.verdict.verifierId.trim() !== item.ownerId.trim();
  }
}

async function commonDir(root: string): Promise<string> {
  const fast = await resolveLocalGitDirs(root);
  if (fast !== undefined) return fast.commonDir;
  const raw = await execGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return realpath(raw.replace(/\r?\n$/u, ''));
}

export async function verifyDispatchTarget(repoRoot: string, storePath: string, request: DispatchRequest): Promise<void> {
  if (!isAbsolute(repoRoot) || !isAbsolute(storePath)) reject('repository root and work store path must be absolute');
  if (!isWellFormedRequest(request)) reject('request is not reserved or issued with valid task and head identifiers');
  const store = await loadWorkStore(storePath);
  const matches = store.items.filter((item) => item.id === request.taskId);
  if (matches.length !== 1) reject('task is missing or ambiguous');
  const item = matches[0];
  if (item === undefined || item.activeRun !== undefined) reject('task has an active run or missing target');
  if (!stageAllowed(item, request)) reject('task stage does not allow this dispatch');
  if (request.stage === 'full-check') {
    const blockers = blockingGateDisplayIds(store, request.taskId);
    if (blockers.length > 0) {
      reject(`full-check capacity is in use by ${blockers.join(', ')}; retry after the active gate finishes`);
    }
  }
  if (!isAbsolute(item.binding.worktreeRoot)) reject('registered task worktree path must be absolute');

  let canonicalRepo: string;
  let canonicalWorktree: string;
  try {
    [canonicalRepo, canonicalWorktree] = await Promise.all([realpath(repoRoot), realpath(item.binding.worktreeRoot)]);
  } catch {
    reject('repository or task worktree is unreadable');
  }
  if (canonicalWorktree !== item.binding.worktreeRoot) {
    reject('registered task worktree path is not its canonical absolute path');
  }
  const [reportedRepoRoot, reportedWorktreeRoot] = await Promise.all([
    gitWorktreeRoot(canonicalRepo),
    gitWorktreeRoot(canonicalWorktree),
  ]);
  if (await realpath(reportedRepoRoot.replace(/\r?\n$/u, '')) !== canonicalRepo
    || await realpath(reportedWorktreeRoot.replace(/\r?\n$/u, '')) !== canonicalWorktree) {
    reject('repository or registered task path is not a Git worktree root');
  }
  const [repoCommon, worktreeCommon] = await Promise.all([commonDir(canonicalRepo), commonDir(canonicalWorktree)]);
  if (repoCommon !== worktreeCommon) reject('repository does not share the registered Git common directory');

  let branch: string;
  const fastBranch = await tryResolveSymbolicRef(canonicalWorktree, 'HEAD');
  if (fastBranch === null) {
    reject('worktree is detached or branch is unreadable');
  } else if (typeof fastBranch === 'string') {
    branch = fastBranch;
  } else {
    try {
      branch = (await execGit(canonicalWorktree, ['symbolic-ref', '--quiet', 'HEAD'])).replace(/\r?\n$/u, '');
    } catch {
      reject('worktree is detached or branch is unreadable');
    }
  }
  if (branch !== `refs/heads/${item.binding.branch}`) reject('checked out branch does not match the task binding');
  const fastClean = await tryIsWorktreeCleanAtHead(canonicalWorktree);
  if (fastClean === false) reject('worktree has tracked or untracked changes');
  if (fastClean === undefined) {
    const dirty = await execGit(canonicalWorktree, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all']);
    if (dirty.length > 0) reject('worktree has tracked or untracked changes');
  }
  const fastHead = await tryResolveLooseCommit(canonicalWorktree, 'HEAD');
  const head = typeof fastHead === 'string'
    ? fastHead
    : (await execGit(canonicalWorktree, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'])).trim();
  if (head !== request.observedHead) reject('observed head no longer matches Git HEAD');
  if (!GIT_OID.test(item.binding.baseSha)) reject('task base commit is malformed');
  const fastAnc = await tryIsLooseCommitAncestor(canonicalWorktree, item.binding.baseSha, head);
  if (fastAnc === false) {
    reject('current head is not descended from the task base');
  } else if (fastAnc === undefined) {
    try {
      await execGit(canonicalWorktree, ['merge-base', '--is-ancestor', item.binding.baseSha, head]);
    } catch {
      reject('current head is not descended from the task base');
    }
  }
}
