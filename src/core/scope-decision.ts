import { createHash } from 'node:crypto';
import type { ScopeReviewRecord } from './scope-review-record.js';

export interface ScopeTarget extends ScopeReviewRecord {
  readonly taskId: string;
  readonly ownerId: string;
  readonly ranAt: string;
}

export interface ScopeDecision {
  readonly target: ScopeTarget;
  readonly verifierId: string;
  readonly decision: 'approve' | 'split';
  readonly reason: string;
}

const targetFields = ['taskId', 'ownerId', 'baseSha', 'headSha', 'policyHash', 'maxDiffLines', 'changedLineCount', 'ranAt'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOwn(record: Record<string, unknown>, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, field);
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !value.endsWith('Z')) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function validTarget(value: unknown): value is ScopeTarget {
  if (!isRecord(value) || !targetFields.every((field) => hasOwn(value, field))) return false;
  if (!nonblank(value.taskId) || !nonblank(value.ownerId) || !nonblank(value.baseSha)
    || !nonblank(value.headSha) || !nonblank(value.policyHash) || !validTimestamp(value.ranAt)) return false;
  return Number.isSafeInteger(value.maxDiffLines) && (value.maxDiffLines as number) > 0
    && Number.isSafeInteger(value.changedLineCount)
    && (value.changedLineCount as number) > (value.maxDiffLines as number);
}

function copyTarget(target: ScopeTarget): ScopeTarget {
  return {
    taskId: target.taskId,
    ownerId: target.ownerId,
    baseSha: target.baseSha,
    headSha: target.headSha,
    policyHash: target.policyHash,
    maxDiffLines: target.maxDiffLines,
    changedLineCount: target.changedLineCount,
    ranAt: target.ranAt,
  };
}

export function scopeTargetKey(target: ScopeTarget): string {
  if (!validTarget(target)) throw new Error('Invalid scope target');
  return createHash('sha256').update(JSON.stringify([
    target.taskId,
    target.ownerId,
    target.baseSha,
    target.headSha,
    target.policyHash,
    target.maxDiffLines,
    target.changedLineCount,
    target.ranAt,
  ]), 'utf8').digest('hex');
}

export function makeScopeDecision(
  target: ScopeTarget,
  key: string,
  verifierId: string,
  decision: string,
  reason: string,
): ScopeDecision {
  if (!validTarget(target)) throw new Error('Invalid scope target');
  if (key !== scopeTargetKey(target)) throw new Error('Scope target key mismatch');
  if (!nonblank(verifierId) || verifierId.trim() === target.ownerId.trim()) throw new Error('Invalid independent verifier');
  if (decision !== 'approve' && decision !== 'split') throw new Error('Invalid scope decision');
  if (!nonblank(reason)) throw new Error('Invalid scope decision reason');
  return { target: copyTarget(target), verifierId: verifierId.trim(), decision, reason: reason.trim() };
}

export function scopeDecisionApplies(value: unknown, target: ScopeTarget): value is ScopeDecision {
  if (!validTarget(target) || !isRecord(value)) return false;
  if (!hasOwn(value, 'target') || !hasOwn(value, 'verifierId') || !hasOwn(value, 'decision') || !hasOwn(value, 'reason')) return false;
  if (!nonblank(value.verifierId) || value.verifierId.trim() === target.ownerId.trim() || !nonblank(value.reason)) return false;
  if (value.decision !== 'approve' && value.decision !== 'split') return false;
  const decisionTarget = value.target;
  if (!validTarget(decisionTarget)) return false;
  return targetFields.every((field) => decisionTarget[field] === target[field]);
}
