import { realpath } from 'node:fs/promises';
import type { WorkItem } from '../types.js';
import { loadWorkStore } from './work.js';
import type { DispatchRequest } from './dispatch-state.js';
import { execGit } from './git.js';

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
        && item.verdict.verifierId !== item.ownerId;
  }
}

async function commonDir(root: string): Promise<string> {
  const raw = await execGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return realpath(raw.replace(/\r?\n$/u, ''));
}

export async function verifyDispatchTarget(repoRoot: string, storePath: string, request: DispatchRequest): Promise<void> {
  if (!isWellFormedRequest(request)) reject('request is not reserved or issued with valid task and head identifiers');
  const store = await loadWorkStore(storePath);
  const matches = store.items.filter((item) => item.id === request.taskId);
  if (matches.length !== 1) reject('task is missing or ambiguous');
  const item = matches[0];
  if (item === undefined || item.activeRun !== undefined) reject('task has an active run or missing target');
  if (!stageAllowed(item, request)) reject('task stage does not allow this dispatch');

  let canonicalRepo: string;
  let canonicalWorktree: string;
  try {
    [canonicalRepo, canonicalWorktree] = await Promise.all([realpath(repoRoot), realpath(item.binding.worktreeRoot)]);
  } catch {
    reject('repository or task worktree is unreadable');
  }
  if (canonicalRepo !== canonicalWorktree) reject('repository does not match the registered worktree');
  const reportedRoot = (await execGit(canonicalRepo, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/u, '');
  if (await realpath(reportedRoot) !== canonicalRepo) reject('repository path is not the canonical worktree root');
  const [repoCommon, worktreeCommon] = await Promise.all([commonDir(canonicalRepo), commonDir(canonicalWorktree)]);
  if (repoCommon !== worktreeCommon) reject('repository does not share the registered Git common directory');

  let branch: string;
  try {
    branch = (await execGit(canonicalRepo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).replace(/\r?\n$/u, '');
  } catch {
    reject('worktree is detached or branch is unreadable');
  }
  if (branch !== item.binding.branch) reject('checked out branch does not match the task binding');
  const dirty = await execGit(canonicalRepo, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all']);
  if (dirty.length > 0) reject('worktree has tracked or untracked changes');
  const head = (await execGit(canonicalRepo, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'])).trim();
  if (head !== request.observedHead) reject('observed head no longer matches Git HEAD');
  if (!GIT_OID.test(item.binding.baseSha)) reject('task base commit is malformed');
  try {
    await execGit(canonicalRepo, ['merge-base', '--is-ancestor', item.binding.baseSha, head]);
  } catch {
    reject('current head is not descended from the task base');
  }
}
