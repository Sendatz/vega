import { randomUUID } from 'node:crypto';
import type { VerdictRecord, WorkItem } from '../types.js';

const approvalIdPattern = /^(?:task-|w)[1-9]\d*:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function newApprovalId(taskId: string): string {
  return `${taskId}:${randomUUID()}`;
}

export function isApprovalId(value: unknown): value is string {
  return typeof value === 'string' && approvalIdPattern.test(value);
}

export function unsavedTaskReviews(items: readonly WorkItem[]): (record: VerdictRecord) => boolean {
  const saved = new Set(items.flatMap(({ id, history }) => history.flatMap(({ approvalId }) =>
    approvalId !== undefined && approvalId.startsWith(`${id}:`) ? [approvalId] : [])));
  return ({ approvalId }) => approvalId !== undefined && !saved.has(approvalId);
}
