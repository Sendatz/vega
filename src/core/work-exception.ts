import { isDeepStrictEqual } from 'node:util';
import type {
  ExceptionReceipt, ExceptionTarget, GateFailure, VerdictAuthPolicy, WorkEvent, WorkItem,
} from '../types.js';
import { exceptionTargetId } from './task-exception-target.js';
import { createTaskException, taskExceptionValid } from './task-exception.js';
import { formatTaskDisplayId } from './work.js';

type Approval = Pick<ExceptionReceipt, 'signedBy' | 'reason' | 'proof' | 'expiresAt'>;

interface FailedCheck {
  readonly gate: GateFailure;
  readonly target: ExceptionTarget;
}

function failedCheck(item: WorkItem): FailedCheck | undefined {
  if (item.stage !== 'in-progress') return undefined;
  const gate = item.lastGate;
  const target = gate?.exceptionTarget;
  if (gate === undefined || target === undefined) return undefined;
  const bound = target.headSha === gate.headSha && target.taskId === item.id
    && target.ownerId === item.ownerId && target.baseSha === item.binding.baseSha;
  return bound ? { gate, target } : undefined;
}

function followsFailedCheck(history: readonly WorkEvent[]): boolean {
  const event = history.findLast((entry) => entry.cause !== 'exception');
  return event?.cause === 'gate' && event.to === 'in-progress';
}

function notBefore(now: string, earlier: string): boolean {
  return Date.parse(now) >= Date.parse(earlier);
}

function approvalOf({ signedBy, reason, proof, expiresAt }: ExceptionReceipt): Approval {
  return { signedBy, reason, proof, expiresAt };
}

export function appendTaskException(
  item: WorkItem, targetId: string, approval: Approval, auth: VerdictAuthPolicy | undefined, now: string,
): WorkItem {
  const displayId = formatTaskDisplayId(item.id);
  if (item.activeRun !== undefined) throw new Error(`${displayId} has an active ${item.activeRun.kind} run.`);
  const failed = failedCheck(item);
  const latest = item.history.at(-1);
  if (failed === undefined || latest === undefined || !followsFailedCheck(item.history)) {
    throw new Error(`${displayId} has no failed check that can take an exception.`);
  }
  const { gate, target } = failed;
  if (exceptionTargetId(target) !== targetId) throw new Error(`Exception target does not match the failed check on ${displayId}.`);
  const receipt = createTaskException(target, approval, auth, now);
  if (![gate.ranAt, item.updatedAt, latest.at].every((earlier) => notBefore(now, earlier))) {
    throw new Error(`Exception time is earlier than the record of ${displayId}.`);
  }
  const prior = latest.exception;
  if (prior !== undefined && !notBefore(now, prior.expiresAt)) {
    if (taskExceptionValid(prior, target, auth, now) && isDeepStrictEqual(approvalOf(prior), approval)) return item;
    throw new Error(`${displayId} already has a different active exception.`);
  }
  const event: WorkEvent = {
    at: receipt.signedAt, from: 'in-progress', to: 'in-progress', cause: 'exception', exception: receipt,
  };
  return { ...item, updatedAt: now, history: [...item.history, event] };
}

export function pendingTaskException(
  item: WorkItem, target: ExceptionTarget, auth: VerdictAuthPolicy | undefined, now: string,
): ExceptionReceipt | undefined {
  if (item.activeRun !== undefined && item.activeRun.kind !== 'gate') return undefined;
  const failed = failedCheck(item);
  const event = item.history.at(-1);
  const receipt = event?.exception;
  if (failed === undefined || event === undefined || receipt === undefined) return undefined;
  const recorded = event.cause === 'exception' && event.from === 'in-progress' && event.to === 'in-progress'
    && event.at === receipt.signedAt && notBefore(receipt.signedAt, failed.gate.ranAt)
    && followsFailedCheck(item.history);
  if (!recorded || !taskExceptionValid(receipt, target, auth, now)) return undefined;
  return exceptionTargetId(failed.target) === exceptionTargetId(target) ? receipt : undefined;
}
