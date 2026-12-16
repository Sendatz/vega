import type { WorkItem } from '../types.js';
import { scopeDecisionApplies, type ScopeDecision } from './scope-decision.js';

export interface SplitFields {
  readonly splitFrom?: { readonly parentId: string; readonly position: number; readonly planHash: string };
  readonly splitInto?: { readonly headSha: string; readonly planHash: string; readonly childIds: readonly string[] };
}

interface SplitFrom {
  readonly parentId: string;
  readonly position: number;
  readonly planHash: string;
}

interface SplitInto {
  readonly headSha: string;
  readonly planHash: string;
  readonly childIds: readonly string[];
}

const splitFromFields = ['parentId', 'position', 'planHash'] as const;
const splitIntoFields = ['headSha', 'planHash', 'childIds'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

function isNonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlanHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function parseSplitFrom(value: unknown): SplitFrom | undefined {
  if (!isRecord(value) || !hasExactFields(value, splitFromFields)) return undefined;
  if (!isNonblank(value.parentId) || !Number.isSafeInteger(value.position)
    || (value.position as number) < 0 || !isPlanHash(value.planHash)) return undefined;
  return { parentId: value.parentId, position: value.position as number, planHash: value.planHash };
}

function parseSplitInto(value: unknown): SplitInto | undefined {
  if (!isRecord(value) || !hasExactFields(value, splitIntoFields) || !isNonblank(value.headSha)
    || !isPlanHash(value.planHash) || !Array.isArray(value.childIds) || value.childIds.length < 2) return undefined;
  const childIds: string[] = [];
  const uniqueIds = new Set<string>();
  for (let index = 0; index < value.childIds.length; index += 1) {
    if (!Object.hasOwn(value.childIds, index)) return undefined;
    const childId: unknown = value.childIds[index];
    if (!isNonblank(childId) || uniqueIds.has(childId)) return undefined;
    uniqueIds.add(childId);
    childIds.push(childId);
  }
  return { headSha: value.headSha, planHash: value.planHash, childIds };
}

function validParentDecision(item: WorkItem, splitInto: SplitInto, latest: (item: WorkItem) => ScopeDecision | undefined): boolean {
  if (item.stage !== 'in-progress' && item.stage !== 'stopped') return false;
  const decision = latest(item);
  if (decision === undefined || decision.decision !== 'split' || typeof decision.target !== 'object' || decision.target === null) return false;
  const target = {
    ...decision.target,
    taskId: item.id,
    ownerId: item.ownerId,
    headSha: splitInto.headSha,
  };
  return scopeDecisionApplies(decision, target);
}

export function validSplitLinks(
  items: readonly (WorkItem & SplitFields)[],
  latest: (item: WorkItem) => ScopeDecision | undefined,
): boolean {
  const byId = new Map<string, WorkItem & SplitFields>();
  for (const item of items) {
    if (byId.has(item.id)) return false;
    byId.set(item.id, item);
  }

  const splitFromById = new Map<string, SplitFrom>();
  const splitIntoById = new Map<string, SplitInto>();
  for (const item of items) {
    const record = item as WorkItem & SplitFields & Record<string, unknown>;
    if (('splitFrom' in record && !Object.hasOwn(record, 'splitFrom'))
      || ('splitInto' in record && !Object.hasOwn(record, 'splitInto'))) return false;
    if (Object.hasOwn(record, 'splitFrom')) {
      const splitFrom = parseSplitFrom(record.splitFrom);
      if (splitFrom === undefined) return false;
      splitFromById.set(item.id, splitFrom);
    }
    if (Object.hasOwn(record, 'splitInto')) {
      const splitInto = parseSplitInto(record.splitInto);
      if (splitInto === undefined) return false;
      splitIntoById.set(item.id, splitInto);
    }
  }

  const parentForChild = new Map<string, string>();
  for (const [parentId, splitInto] of splitIntoById) {
    const parent = byId.get(parentId);
    if (parent === undefined || !validParentDecision(parent, splitInto, latest)) return false;
    for (let position = 0; position < splitInto.childIds.length; position += 1) {
      const childId = splitInto.childIds[position];
      if (childId === undefined || childId === parentId || parentForChild.has(childId)) return false;
      const child = byId.get(childId);
      const splitFrom = splitFromById.get(childId);
      if (child === undefined || splitFrom === undefined || splitFrom.parentId !== parentId
        || splitFrom.position !== position || splitFrom.planHash !== splitInto.planHash) return false;
      parentForChild.set(childId, parentId);
    }
  }

  for (const [childId, splitFrom] of splitFromById) {
    const splitInto = splitIntoById.get(splitFrom.parentId);
    if (splitInto === undefined || splitFrom.position >= splitInto.childIds.length
      || splitInto.childIds[splitFrom.position] !== childId || splitFrom.planHash !== splitInto.planHash) return false;
  }

  const remainingChildren = new Map<string, number>();
  const ready: string[] = [];
  for (const item of items) {
    const childCount = splitIntoById.get(item.id)?.childIds.length ?? 0;
    remainingChildren.set(item.id, childCount);
    if (childCount === 0) ready.push(item.id);
  }
  let visited = 0;
  for (let index = 0; index < ready.length; index += 1) {
    const childId = ready[index];
    if (childId === undefined) return false;
    visited += 1;
    const parentId = parentForChild.get(childId);
    if (parentId === undefined) continue;
    const remaining = remainingChildren.get(parentId);
    if (remaining === undefined) return false;
    const next = remaining - 1;
    remainingChildren.set(parentId, next);
    if (next === 0) ready.push(parentId);
  }
  return visited === items.length;
}
