import { createHash } from 'node:crypto';
import type { WorkItem, WorkStore, WorkSplitFields } from '../types.js';
import { pathApiFor } from './path-flavor.js';
import { scopeTargetKey } from './scope-decision.js';
import {
  latestScopeDecision, allocateWorkId, createWork, hasRegisteredFixedTests, isOpenWorkItem, isWorkStore, resolveWorkItem,
} from './work.js';
import type { NewWork } from './work.js';

export interface SplitWorkResult {
  readonly store: WorkStore;
  readonly childIds: readonly string[];
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalized(value: string): string {
  return value.trim();
}

function normalizedWorktree(worktreeRoot: string): string {
  return pathApiFor(worktreeRoot).normalize(worktreeRoot);
}

function validBranch(branch: string): boolean {
  if (branch !== branch.trim() || branch.length === 0 || branch === '@' || branch.startsWith('-')
    || branch.includes('..') || branch.includes('@{') || /[\u0000-\u0020\u007f~^:?*[\\]/u.test(branch)) return false;
  return branch.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.')
    && !part.toLowerCase().endsWith('.lock'));
}

function validChild(input: NewWork): boolean {
  return (input.kind === 'bug' || input.kind === 'change')
    && nonblank(input.title) && nonblank(input.contract) && nonblank(input.ownerId)
    && (input.model === undefined || nonblank(input.model))
    && (input.binding.ownership === 'vega' || input.binding.ownership === 'external')
    && pathApiFor(input.binding.worktreeRoot).isAbsolute(input.binding.worktreeRoot)
    && normalizedWorktree(input.binding.worktreeRoot) === input.binding.worktreeRoot
    && validBranch(input.binding.branch)
    && nonblank(input.binding.baseRef) && input.binding.baseRef === input.binding.baseRef.trim()
    && nonblank(input.binding.baseSha) && input.binding.baseSha === input.binding.baseSha.trim();
}

function bindingValues(input: NewWork): readonly string[] {
  return [input.binding.ownership, input.binding.worktreeRoot, input.binding.branch, input.binding.baseRef, input.binding.baseSha].map(normalized);
}

function planHash(targetKey: string, reviewer: string, reason: string, children: readonly NewWork[]): string {
  const values: (string | readonly string[])[] = [targetKey, normalized(reviewer), normalized(reason)];
  for (const child of children) {
    values.push(child.kind, normalized(child.title), normalized(child.contract ?? ''), normalized(child.ownerId), normalized(child.model ?? ''), bindingValues(child));
  }
  return createHash('sha256').update(JSON.stringify(values), 'utf8').digest('hex');
}

function validateBindings(store: WorkStore, parent: WorkItem, children: readonly NewWork[]): void {
  const worktrees = new Set<string>();
  const branches = new Set<string>();
  const occupied = store.items.filter((item) => item.id === parent.id || (item.id !== parent.id && isOpenWorkItem(item)));
  for (const item of occupied) {
    worktrees.add(normalizedWorktree(item.binding.worktreeRoot));
    branches.add(item.binding.branch);
  }
  for (const child of children) {
    const worktree = normalizedWorktree(child.binding.worktreeRoot);
    const branch = child.binding.branch;
    if (worktrees.has(worktree) || branches.has(branch)) throw new Error('Split children require distinct worktrees and branches.');
    worktrees.add(worktree);
    branches.add(branch);
  }
}

export function splitWork(store: WorkStore, parentId: string, headSha: string, children: readonly NewWork[], now: string): SplitWorkResult {
  if (!isWorkStore(store)) throw new Error('Invalid work store.');
  if (!nonblank(parentId) || !nonblank(headSha) || !Array.isArray(children) || children.length < 2) throw new Error('Invalid split request.');
  for (let index = 0; index < children.length; index += 1) {
    if (!Object.hasOwn(children, index) || children[index] === undefined || !validChild(children[index])) throw new Error('Every split child needs a complete explicit contract and binding.');
  }
  const parent = resolveWorkItem(store, parentId);
  if (parent === undefined) throw new Error(`Unknown split parent ${parentId}.`);
  if (hasRegisteredFixedTests(parent)) throw new Error(`${parent.id} has registered fixed tests and cannot be split.`);
  const linkedParent = parent as WorkItem & WorkSplitFields;
  const decision = latestScopeDecision(parent);
  if (decision === undefined || decision.decision !== 'split' || decision.target.taskId !== parent.id
    || decision.target.ownerId !== parent.ownerId || decision.target.headSha !== headSha) throw new Error('Split requires a current independent decision for the requested parent and head.');
  const hash = planHash(scopeTargetKey(decision.target), decision.verifierId, decision.reason, children);
  if (linkedParent.splitInto !== undefined) {
    if (linkedParent.splitInto.headSha === headSha && linkedParent.splitInto.planHash === hash) {
      return { store, childIds: linkedParent.splitInto.childIds };
    }
    throw new Error('A conflicting split plan already exists.');
  }
  if (parent.stage !== 'in-progress' || parent.activeRun !== undefined) throw new Error('A new split requires an inactive in-progress parent.');
  validateBindings(store, parent, children);

  let nextSeq = store.nextSeq;
  const childIds: string[] = [];
  const created: WorkItem[] = [];
  for (let position = 0; position < children.length; position += 1) {
    const input = children[position];
    if (input === undefined) throw new Error('Split child list has a hole.');
    const allocated = allocateWorkId({ ...store, nextSeq, items: [...store.items, ...created] });
    nextSeq = allocated.nextSeq;
    childIds.push(allocated.id);
    const child = createWork(input, allocated.id, now);
    created.push({ ...child, splitFrom: { parentId: parent.id, position, planHash: hash } } as WorkItem & WorkSplitFields);
  }
  const nextParent = { ...parent, splitInto: { headSha, planHash: hash, childIds } } as WorkItem & WorkSplitFields;
  const parentIndex = store.items.findIndex((item) => item.id === parent.id);
  const items = store.items.map((item, index) => index === parentIndex ? nextParent : item).concat(created);
  const next: WorkStore = { ...store, updatedAt: now, nextSeq, items };
  if (!isWorkStore(next)) throw new Error('Split produced an invalid work family.');
  return { store: next, childIds };
}
