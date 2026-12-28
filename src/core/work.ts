import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type {
  ExceptionReceipt,
  FixedTestPair,
  GateFailure,
  GateProof,
  GateRuntimeReceipt,
  LandingAction,
  MistakeClass,
  OpenWorkStage,
  RejectedChange,
  ReproProof,
  StopTheLineReason,
  TestExecutionEvidence,
  WorkActiveRun,
  WorkBinding,
  WorkEvent,
  WorkItem,
  WorkKind,
  WorkLanding,
  WorkMetrics,
  WorkNext,
  WorkObservation,
  WorkRemoteObservation,
  WorkStage,
  WorkStore,
  WorkVerdictRef,
} from '../types.js';
import { pathApiFor } from './path-flavor.js';
import { isAgentHarness } from './agent-router.js';
import { readJsonIfExists, writeJsonAtomic } from './cache.js';
import { isFixedTestPair, sameFixedTests } from './fixed-tests.js';
import { isGateRuntimeReceipt } from './gate-runtime-receipt.js';
import { acquireLock, readInProcessLockEpoch, releaseLock, waitForInProcessLockRelease } from './lock.js';
import type { LockHandle } from './lock.js';
import { createLockOwners, type LockOwners } from './lock-owner.js';
import { mergeHold } from './merge-hold.js';
import type { MergeHold } from './merge-hold.js';
import type { RequiredCiVerdict, RequiredCheckState } from './required-ci.js';
import { isRejectedChange, matchesRejectedChange } from './review-rejection.js';
import type { ScopeReviewRecord } from './scope-review-record.js';
import { scopeDecisionApplies } from './scope-decision.js';
import type { ScopeDecision, ScopeTarget } from './scope-decision.js';
import { validSplitLinks } from './work-split-links.js';
import { isExceptionTarget } from './task-exception-target.js';
import { isExceptionReceipt } from './task-exception.js';
import { isTaskAttribution, snapshotTaskIdentity } from './task-attribution.js';
import { classifyTaskModel, requireTaskIdentity } from './task-model.js';
import { exceptionSummary, hasExceptionSummary } from './task-exception-text.js';
import { isApprovalId } from './task-review-commit.js';

export interface NewWork {
  readonly title: string;
  readonly kind: WorkKind;
  readonly contract?: string;
  readonly ownerId: string;
  readonly model?: string;
  readonly harness?: string;
  readonly binding: WorkBinding;
}

export interface ReproRun {
  readonly command: readonly string[];
  readonly exitCode: number | null;
  readonly signal?: string | null;
  readonly timedOut: boolean;
  readonly stdoutDigest: string;
  readonly stderrDigest: string;
  readonly baseSha: string;
  readonly isolated: boolean;
  readonly durationMs: number;
  readonly workspaceDigest?: string;
  readonly fixedTests?: FixedTestPair;
}

export type GateOutcome =
  | { readonly passed: true; readonly proof: GateProof }
  | { readonly passed: false; readonly failure: GateFailure; readonly reason?: string };

export type WorkVerdictInput =
  | {
      readonly decision: 'pass' | 'pass-notes';
      readonly prRef: string;
      readonly verifierId: string;
      readonly headSha: string;
      readonly patchId: string;
      readonly recordedAt: string;
      readonly approvalId?: string;
      readonly scopeDecision?: ScopeDecision;
      readonly deltaFingerprint?: string;
    }
  | {
      readonly decision: 'fail';
      readonly verifierId: string;
      readonly summary: string;
      readonly scopeDecision?: ScopeDecision;
      readonly deltaFingerprint?: string;
    };

type ReviewScopeInput = Pick<WorkVerdictInput, 'decision' | 'verifierId' | 'scopeDecision'>;

export interface NextContext {
  readonly svegaRoot: string;
  readonly trunkRef?: string;
  readonly verifySurface?: string;
  readonly landingAction?: LandingAction;
  readonly requiredCi?: RequiredCiVerdict;
  readonly impactError?: unknown;
}

const requiredCheckStates: ReadonlySet<RequiredCheckState> = new Set(['passed', 'pending', 'failed', 'unproven', 'missing']);

function isRequiredCiCheck(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  const check = value as Record<string, unknown>;
  return typeof check.name === 'string' && check.name.trim() !== ''
    && requiredCheckStates.has(check.state as RequiredCheckState);
}

function isRequiredCiVerdict(value: unknown): value is RequiredCiVerdict {
  if (value === null || typeof value !== 'object') return false;
  const verdict = value as Record<string, unknown>;
  if (verdict.status === 'none-required') return !('checks' in verdict);
  if (verdict.status === 'list-unreadable' || verdict.status === 'runs-unreadable') return typeof verdict.reason === 'string';
  if (!requiredCheckStates.has(verdict.status as RequiredCheckState)) return false;
  if (!Array.isArray(verdict.checks)) return false;
  const checks: readonly unknown[] = Array.from(verdict.checks);
  if (!checks.every(isRequiredCiCheck)) return false;
  return verdict.status !== 'passed'
    || (checks.length > 0
      && checks.every((check) => (check as Record<string, unknown>).state === 'passed')
      && new Set(checks.map((check) => (check as Record<string, unknown>).name)).size === checks.length);
}

export function formatTrunkImpactError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const first = message.split('\n')[0] ?? '';
  return first === '' ? 'unknown error' : first;
}

function formatMergeHold(hold: MergeHold): string {
  switch (hold.kind) {
    case 'ci-unreadable':
      return hold.reason === '' ? 'required CI data is unreadable' : `required CI data is unreadable (${hold.reason})`;
    case 'ci-failed':
      return `required checks failed: ${hold.checks.join(', ')}`;
    case 'ci-pending':
      return `required checks are pending: ${hold.checks.join(', ')}`;
    case 'ci-unconfirmed':
      return `required checks are unconfirmed: ${hold.checks.join(', ')}`;
    case 'impact-unresolved':
      return hold.impact === 'not-evaluated'
        ? 'trunk impact has not been evaluated'
        : `trunk impact requires ${hold.impact}`;
  }
}

const workStages: ReadonlySet<unknown> = new Set<WorkStage>([
  'created', 'base-result-recorded', 'in-progress', 'checks-passed', 'review-passed', 'merged', 'stopped',
]);
const openWorkStages: ReadonlySet<unknown> = new Set<OpenWorkStage>([
  'created', 'base-result-recorded', 'in-progress', 'checks-passed', 'review-passed',
]);
const stopReasons: ReadonlySet<unknown> = new Set<StopTheLineReason>([
  'cannot-reproduce', 'expected-behavior', 'high-risk', 'user-requested-stop', 'retry-limit-reached',
]);
const eventCauses: ReadonlySet<unknown> = new Set<WorkEvent['cause']>([
  'add', 'repro', 'gate', 'verdict', 'land', 'stop', 'observed', 'exception',
]);

const legacyStageMap: Readonly<Record<string, WorkStage>> = {
  framed: 'created',
  'repro-verified': 'base-result-recorded',
  building: 'in-progress',
  gated: 'checks-passed',
  verified: 'review-passed',
  created: 'created',
  'base-result-recorded': 'base-result-recorded',
  'in-progress': 'in-progress',
  'checks-passed': 'checks-passed',
  'review-passed': 'review-passed',
  merged: 'merged',
  stopped: 'stopped',
};

const legacyStopReasonMap: Readonly<Record<string, StopTheLineReason>> = {
  'not-reproduced': 'cannot-reproduce',
  'cannot-reproduce': 'cannot-reproduce',
  'expected-behavior': 'expected-behavior',
  'high-risk': 'high-risk',
  'operator-hold': 'user-requested-stop',
  'user-requested-stop': 'user-requested-stop',
  'max-retries': 'retry-limit-reached',
  'retry-limit-reached': 'retry-limit-reached',
};

export interface ParsedTaskId {
  readonly seq: number;
  readonly kind: 'task' | 'legacy';
}

export function parseTaskId(raw: string): ParsedTaskId | undefined {
  const trimmed = raw.trim();
  const taskMatch = /^task-([1-9]\d*)$/.exec(trimmed);
  if (taskMatch?.[1] !== undefined) {
    const seq = Number(taskMatch[1]);
    return Number.isSafeInteger(seq) ? { seq, kind: 'task' } : undefined;
  }
  const legacyMatch = /^w([1-9]\d*)$/.exec(trimmed);
  if (legacyMatch?.[1] !== undefined) {
    const seq = Number(legacyMatch[1]);
    return Number.isSafeInteger(seq) ? { seq, kind: 'legacy' } : undefined;
  }
  return undefined;
}

export function formatTaskDisplayId(id: string): string {
  const parsed = parseTaskId(id);
  return parsed === undefined ? id : `task-${parsed.seq}`;
}

export function formatTaskLabel(item: Pick<WorkItem, 'id' | 'title'>): string {
  return `${formatTaskDisplayId(item.id)}  ${item.title}`;
}

export function decodeWorkStage(value: unknown): WorkStage | undefined {
  if (typeof value !== 'string') return undefined;
  return Object.hasOwn(legacyStageMap, value) ? legacyStageMap[value] : undefined;
}

export function decodeStopReason(value: unknown): StopTheLineReason | undefined {
  if (typeof value !== 'string') return undefined;
  return Object.hasOwn(legacyStopReasonMap, value) ? legacyStopReasonMap[value] : undefined;
}

export function formatTaskStageLabel(target: WorkItem | WorkStage): string {
  if (typeof target !== 'string') {
    if (target.stage === 'base-result-recorded') {
      return target.repro.expectation === 'pass' || target.repro.exitCode === 0
        ? 'Command passed on base'
        : 'Bug reproduced';
    }
    if (target.stage === 'merged') {
      if (target.landing.source === 'github') return 'PR merged';
      if (target.landing.source === 'local-git') return 'Commit included in target';
      return 'Merged (merge source unknown)';
    }
    return formatTaskStageLabel(target.stage);
  }
  switch (target) {
    case 'created': return 'Created';
    case 'base-result-recorded': return 'Bug reproduced';
    case 'in-progress': return 'In progress';
    case 'checks-passed': return 'Checks passed';
    case 'review-passed': return 'Independent review passed';
    case 'merged': return 'PR merged';
    case 'stopped': return 'Stopped';
  }
}

export function formatStopReasonLabel(reason: StopTheLineReason): string {
  switch (reason) {
    case 'cannot-reproduce': return 'Could not reproduce the issue';
    case 'expected-behavior': return 'Behavior is as intended';
    case 'high-risk': return 'Risk is too high to proceed';
    case 'user-requested-stop': return 'Stopped at the user’s request';
    case 'retry-limit-reached': return 'Retry limit reached';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isNonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isCount(value: unknown): value is number {
  return isNonnegative(value) && Number.isSafeInteger(value);
}

function isWorkBinding(value: unknown): value is WorkBinding {
  if (!isRecord(value)) return false;
  const { ownership, worktreeRoot, branch, baseRef, baseSha } = value;
  return (ownership === 'vega' || ownership === 'external')
    && [worktreeRoot, branch, baseRef, baseSha].every(isText);
}

function isWorkspaceDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && value !== '0'.repeat(64);
}

function isReproProof(value: unknown): value is ReproProof {
  if (!isRecord(value)) return false;
  const { command, exitCode, stdoutDigest, stderrDigest, baseSha, expectation, isolated, durationMs, ranAt, workspaceDigest } = value;
  return Array.isArray(command) && command.length > 0 && command.every((part) => typeof part === 'string')
    && typeof exitCode === 'number' && Number.isSafeInteger(exitCode)
    && [stdoutDigest, stderrDigest, baseSha].every(isText)
    && (expectation === 'fail' || expectation === 'pass')
    && typeof isolated === 'boolean'
    && isNonnegative(durationMs)
    && isTimestamp(ranAt)
    && (workspaceDigest === undefined || isWorkspaceDigest(workspaceDigest));
}

const FIXED_TESTS_NOTE = 'fixed tests registered';

type OutputDigests = Pick<ReproRun, 'stdoutDigest' | 'stderrDigest'>;
type FixedTestBase = OutputDigests & Pick<ReproRun, 'exitCode' | 'isolated' | 'fixedTests'>;

function matchesOutput(pair: unknown, stage: 'base' | 'head', output: OutputDigests | undefined): pair is FixedTestPair {
  return output !== undefined && isFixedTestPair(pair, stage)
    && pair.existing.stdoutDigest === output.stdoutDigest && pair.existing.stderrDigest === output.stderrDigest;
}

function isFixedTestBase(base: FixedTestBase): boolean {
  return base.isolated && base.exitCode === 0 && matchesOutput(base.fixedTests, 'base', base);
}

export function fixedTestsMatch(base: FixedTestBase | undefined, head: unknown, output: OutputDigests | undefined): boolean {
  const registered = base?.fixedTests;
  if (base === undefined || registered === undefined) return head === undefined;
  return isFixedTestBase(base) && matchesOutput(head, 'head', output) && sameFixedTests(registered, head);
}

function isFixedTestEvent(event: WorkEvent): boolean {
  return event.cause === 'repro' && event.note === FIXED_TESTS_NOTE;
}

export function hasRegisteredFixedTests(item: WorkItem): boolean {
  return item.history.some(isFixedTestEvent);
}

export function provesFixedTests(item: WorkItem, head: unknown, output: OutputDigests | undefined): boolean {
  const recorded = 'repro' in item ? item.repro : undefined;
  return hasRegisteredFixedTests(item) === (recorded?.fixedTests !== undefined)
    && fixedTestsMatch(recorded, head, output);
}

function hasValidFixedTests(item: Record<string, unknown>, history: readonly WorkEvent[], task: FailureOwner): boolean {
  const { repro } = task;
  const registrations = history.filter(isFixedTestEvent).length;
  if (registrations === 0) return repro?.fixedTests === undefined;
  if (registrations > 1 || item.kind !== 'change' || item.splitInto !== undefined) return false;
  return item.stage === 'stopped' || (repro !== undefined && repro.expectation === 'pass'
    && repro.baseSha === task.baseSha && isFixedTestBase(repro));
}

function isFormalModelGateOutcome(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { id, origin, policy, blocking, solverStatus, mutantStatus, witnessStatus, driftStatus, durationMs } = value;
  if (!isText(id) || !isRecord(origin) || (origin.source !== 'repository' && origin.source !== 'pack') || !isText(origin.root)) {
    return false;
  }
  return (policy === 'advisory' || policy === 'required')
    && typeof blocking === 'boolean'
    && (solverStatus === 'pass' || solverStatus === 'fail' || solverStatus === 'inconclusive' || solverStatus === 'error' || solverStatus === 'skipped')
    && (mutantStatus === 'pass' || mutantStatus === 'fail' || mutantStatus === 'inconclusive' || mutantStatus === 'not-run')
    && (witnessStatus === 'pass' || witnessStatus === 'fail' || witnessStatus === 'inconclusive' || witnessStatus === 'not-run')
    && (driftStatus === 'current' || driftStatus === 'drift' || driftStatus === 'unmapped' || driftStatus === 'unverifiable')
    && isNonnegative(durationMs);
}

function isFailedTestNames(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || value.length > 20) return false;
  const names: readonly unknown[] = value;
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    if (!Object.hasOwn(names, index) || typeof name !== 'string' || Array.from(name).length > 200) return false;
  }
  return true;
}

function isTestExecutionEvidence(value: unknown): value is TestExecutionEvidence {
  if (!isRecord(value)) return false;
  const { status, format, total, passed, failed, skipped, cancelled } = value;
  return (status === 'success' || status === 'failure' || status === 'skipped' || status === 'unknown' || status === 'not-run')
    && (format === undefined || format === 'tap' || format === 'node-spec' || format === 'jest' || format === 'vitest')
    && [total, passed, failed, skipped, cancelled].every((count) => count === undefined || isCount(count));
}

function isScopeReviewRecord(value: unknown): value is ScopeReviewRecord {
  if (!isRecord(value)) return false;
  const { baseSha, headSha, policyHash, maxDiffLines, changedLineCount } = value;
  return [baseSha, headSha, policyHash].every(isText)
    && isCount(maxDiffLines) && maxDiffLines >= 1
    && isCount(changedLineCount) && changedLineCount > maxDiffLines;
}

function hasMatchingExceptionCheck(proof: Record<string, unknown>, checks: readonly Record<string, unknown>[]): boolean {
  const excepted = checks.filter((check) => check.status === 'exception');
  if (!Object.hasOwn(proof, 'exception')) return excepted.length === 0;
  const policies = checks.filter((check) => check.tool === 'policy');
  const [policy] = policies;
  return isExceptionReceipt(proof.exception)
    && policies.length === 1 && excepted.length === 1 && excepted[0] === policy
    && policy !== undefined && !Object.hasOwn(policy, 'customCheckId');
}

function hasValidRuntime(value: Record<string, unknown>, match: (receipt: GateRuntimeReceipt) => boolean): boolean {
  if (!('runtime' in value)) return true;
  return Object.hasOwn(value, 'runtime') && isGateRuntimeReceipt(value.runtime) && match(value.runtime);
}

function isGateProof(value: unknown): value is GateProof {
  if (!isRecord(value) || Object.hasOwn(value, 'exceptionTarget')) return false;
  const { headSha, treeSha, baseSha, policyHash, summary, checks, models, modelWarnings, testMode, testExecution, testBudgetDigest, reproRerun, scopeReview, ranAt } = value;
  const validChecks = Array.isArray(checks) && checks.every((entry) =>
    isRecord(entry) && isText(entry.tool) && (entry.status === 'pass' || entry.status === 'skip' || entry.status === 'exception')
    && (entry.customCheckId === undefined || isText(entry.customCheckId))
    && (entry.execution === undefined || entry.execution === 'success' || entry.execution === 'failure' || entry.execution === 'not-run')
    && (entry.evidence === undefined || entry.evidence === 'static' || entry.evidence === 'exercise'));
  const validModels = models === undefined || (Array.isArray(models) && models.every(isFormalModelGateOutcome));
  const validWarnings = modelWarnings === undefined || (Array.isArray(modelWarnings) && modelWarnings.every(isText));
  const validRepro = reproRerun === undefined || (
    isRecord(reproRerun) && reproRerun.exitCode === 0
    && isText(reproRerun.stdoutDigest) && isText(reproRerun.stderrDigest)
  );
  return [headSha, treeSha, baseSha, policyHash, summary].every(isText)
    && hasValidRuntime(value, (runtime) => runtime.baseSha === baseSha && runtime.headSha === headSha && runtime.policyHash === policyHash)
    && validChecks
    && hasMatchingExceptionCheck(value, checks)
    && validModels
    && validWarnings
    && (testMode === undefined || isText(testMode))
    && (testExecution === undefined || isTestExecutionEvidence(testExecution))
    && (testBudgetDigest === undefined || (typeof testBudgetDigest === 'string' && /^[0-9a-f]{64}$/.test(testBudgetDigest)))
    && validRepro
    && (scopeReview === undefined || isScopeReviewRecord(scopeReview))
    && isTimestamp(ranAt);
}

export function withScopeReview(proof: GateProof, record: ScopeReviewRecord | undefined): GateProof {
  if (record === undefined) return proof;
  if (record.baseSha !== proof.baseSha || record.headSha !== proof.headSha || record.policyHash !== proof.policyHash) {
    throw new Error('Scope review belongs to another gate.');
  }
  const next = { ...proof, scopeReview: record };
  return next;
}

export function gateScopeReview(gate: GateProof): ScopeReviewRecord | undefined {
  if (!('scopeReview' in gate)) return undefined;
  return isScopeReviewRecord(gate.scopeReview) ? gate.scopeReview : undefined;
}

export function scopeTargetForReview(item: WorkItem): ScopeTarget | undefined {
  if (!('gate' in item) || !Object.hasOwn(item.gate, 'scopeReview')) return undefined;
  const record = gateScopeReview(item.gate);
  if (record === undefined || record.baseSha !== item.gate.baseSha
    || record.headSha !== item.gate.headSha || record.policyHash !== item.gate.policyHash) return undefined;
  return {
    taskId: item.id,
    ownerId: item.ownerId,
    ranAt: item.gate.ranAt,
    baseSha: item.gate.baseSha,
    headSha: item.gate.headSha,
    policyHash: item.gate.policyHash,
    maxDiffLines: record.maxDiffLines,
    changedLineCount: record.changedLineCount,
  };
}

export function validateReviewScope(item: WorkItem, input: ReviewScopeInput): boolean {
  const hasRecord = 'gate' in item && Object.hasOwn(item.gate, 'scopeReview');
  const target = scopeTargetForReview(item);
  const decision = input.scopeDecision;
  if (!hasRecord) return decision === undefined;
  if (target === undefined) return false;
  const verifierId = input.verifierId.trim();
  if (decision === undefined) return input.decision === 'fail';
  if (!scopeDecisionApplies(decision, target) || decision.verifierId.trim() !== verifierId) return false;
  return input.decision === 'fail'
    ? decision.decision === 'split'
    : decision.decision === 'approve';
}

export function latestScopeDecision(item: WorkItem): ScopeDecision | undefined {
  for (let index = item.history.length - 1; index >= 0; index -= 1) {
    const event = item.history[index];
    if (event?.cause !== 'verdict') continue;
    if (event.scopeDecision === undefined) return undefined;
    const decision = event.scopeDecision;
    if (!isRecord(decision) || !isRecord(decision.target)) return undefined;
    const target = decision.target;
    if (!scopeDecisionApplies(decision, target)) return undefined;
    if (target.taskId !== item.id || target.ownerId !== item.ownerId
      || decision.verifierId.trim() === item.ownerId.trim()) return undefined;
    return {
      target: {
        taskId: target.taskId,
        ownerId: target.ownerId,
        baseSha: target.baseSha,
        headSha: target.headSha,
        policyHash: target.policyHash,
        maxDiffLines: target.maxDiffLines,
        changedLineCount: target.changedLineCount,
        ranAt: target.ranAt,
      },
      verifierId: decision.verifierId.trim(),
      decision: decision.decision,
      reason: decision.reason.trim(),
    };
  }
  return undefined;
}

export function needsWorkSplit(item: WorkItem): boolean {
  if (item.stage !== 'in-progress') return false;
  const decision = latestScopeDecision(item);
  if (decision?.decision === 'split') return true;
  for (let index = item.history.length - 1; index >= 0; index -= 1) {
    const event = item.history[index];
    if (event?.cause !== 'verdict') continue;
    const recorded = event.scopeDecision;
    return isRecord(recorded) && recorded.decision === 'split';
  }
  return false;
}

function assertWorkNotSplit(item: WorkItem): void {
  if (needsWorkSplit(item)) {
    throw new Error(`${formatTaskDisplayId(item.id)} is held after an independent split review; define separate child contracts before continuing.`);
  }
}

export function reviewScopeAllowsLanding(item: WorkItem): boolean {
  if (item.stage !== 'review-passed') return false;
  const hasRecord = Object.hasOwn(item.gate, 'scopeReview');
  if (!hasRecord) return true;
  const target = scopeTargetForReview(item);
  if (target === undefined) return false;
  if (item.verdict.headSha !== item.gate.headSha) return false;
  const decision = latestScopeDecision(item);
  return decision !== undefined && decision.decision === 'approve'
    && decision.verifierId === item.verdict.verifierId.trim()
    && scopeDecisionApplies(decision, target);
}

interface FailureOwner {
  readonly id: unknown;
  readonly ownerId: unknown;
  readonly baseSha: string;
  readonly repro?: ReproProof | undefined;
}

function isBoundExceptionTarget(value: unknown, headSha: string, task: FailureOwner): boolean {
  return isExceptionTarget(value) && value.headSha === headSha && value.taskId === task.id
    && value.ownerId === task.ownerId && value.baseSha === task.baseSha;
}

function isGateFailure(value: unknown, task: FailureOwner): value is GateFailure {
  if (!isRecord(value)) return false;
  const { headSha, failing, failedTests, models, ranAt } = value;
  const validModels = models === undefined || (Array.isArray(models) && models.every(isFormalModelGateOutcome));
  const validFailedTests = failedTests === undefined || isFailedTestNames(failedTests);
  return isText(headSha) && hasValidRuntime(value, (runtime) => runtime.headSha === headSha)
    && Array.isArray(failing) && failing.every(isText)
    && validFailedTests && validModels && isTimestamp(ranAt)
    && !Object.hasOwn(value, 'exception')
    && (!Object.hasOwn(value, 'exceptionTarget') || isBoundExceptionTarget(value.exceptionTarget, headSha, task));
}

function isWorkVerdictRef(value: unknown): value is WorkVerdictRef {
  if (!isRecord(value)) return false;
  const { prRef, verifierId, decision, headSha, patchId, recordedAt } = value;
  return [prRef, verifierId, headSha, patchId].every(isText)
    && (decision === 'pass' || decision === 'pass-notes')
    && isTimestamp(recordedAt);
}

function isWorkLanding(value: unknown): value is WorkLanding {
  if (!isRecord(value)) return false;
  const { prNumber, mode, source, mergeCommitSha, mergedAt } = value;
  return isCount(prNumber)
    && (mode === 'full' || mode === 'stack')
    && (source === undefined || source === 'github' || source === 'local-git')
    && (mergeCommitSha === undefined || isText(mergeCommitSha))
    && isTimestamp(mergedAt);
}

function isWorkEvent(value: unknown): value is WorkEvent {
  if (!isRecord(value)) return false;
  const { at, from, to, cause, note, implementation, approvalId, rejectedChange } = value;
  return isTimestamp(at)
    && (from === 'none' || workStages.has(from))
    && workStages.has(to)
    && eventCauses.has(cause)
    && (note === undefined || typeof note === 'string')
    && hasValidRuntime(value, () => cause === 'gate')
    && hasMatchingExceptionCause(value)
    && (implementation === undefined || ((cause === 'verdict' || cause === 'gate') && isTaskAttribution(implementation)))
    && (approvalId === undefined
      || (cause === 'verdict' && from === 'checks-passed' && to === 'review-passed' && isApprovalId(approvalId)))
    && (rejectedChange === undefined || isRejectedEvent(from, to, cause, rejectedChange));
}

function isRejectedEvent(from: unknown, to: unknown, cause: unknown, rejectedChange: unknown): boolean {
  return cause === 'verdict'
    && from === 'checks-passed'
    && (to === 'in-progress' || to === 'stopped')
    && isRejectedChange(rejectedChange);
}

function hasMatchingExceptionCause(event: Record<string, unknown>): boolean {
  if (event.cause !== 'exception') return !Object.hasOwn(event, 'exception');
  return event.from === 'in-progress' && event.to === 'in-progress'
    && isExceptionReceipt(event.exception) && event.at === event.exception.signedAt;
}

function isIssuedForTask(receipt: ExceptionReceipt, task: FailureOwner): boolean {
  const { taskId, ownerId, baseSha } = receipt.target;
  return taskId === task.id && ownerId === task.ownerId && baseSha === task.baseSha;
}

function followsItsException(receipt: ExceptionReceipt, history: readonly WorkEvent[]): boolean {
  const index = history.findLastIndex((event) => event.to === 'checks-passed');
  const gate = history[index];
  return gate?.cause === 'gate' && gate.from === 'in-progress'
    && isDeepStrictEqual(history[index - 1]?.exception, receipt)
    && history.slice(index + 1).every((event) => event.to === 'review-passed' || event.to === 'merged');
}

function isTaskGateProof(value: unknown, task: FailureOwner, history: readonly WorkEvent[]): value is GateProof {
  if (!isGateProof(value) || !fixedTestsMatch(task.repro, value.fixedTests, value.reproRerun)) return false;
  const receipt = value.exception;
  if (receipt === undefined) return true;
  const { headSha, treeSha, baseSha, policyHash } = receipt.target;
  const ranAt = Date.parse(value.ranAt);
  return isIssuedForTask(receipt, task)
    && headSha === value.headSha && treeSha === value.treeSha
    && baseSha === value.baseSha && policyHash === value.policyHash
    && ranAt >= Date.parse(receipt.signedAt) && ranAt < Date.parse(receipt.expiresAt)
    && followsItsException(receipt, history);
}

function isWorkEventForItem(value: unknown, itemId: unknown, ownerId: unknown): value is WorkEvent {
  if (!isWorkEvent(value) || value.scopeDecision === undefined) return isWorkEvent(value);
  const decision = value.scopeDecision;
  if (!isRecord(decision) || !isRecord(decision.target)) return false;
  if (!scopeDecisionApplies(decision, decision.target)) return false;
  return value.cause === 'verdict' && value.from === 'checks-passed'
    && ((decision.decision === 'approve' && value.to === 'review-passed')
      || (decision.decision === 'split' && (value.to === 'in-progress' || value.to === 'stopped')))
    && decision.target.taskId === itemId
    && decision.target.ownerId === ownerId
    && decision.verifierId.trim() !== ownerId.trim();
}

function isWorkActiveRun(value: unknown): value is WorkActiveRun {
  if (!isRecord(value)) return false;
  const { kind, pid, token, startedAt, ownerEvidence } = value;
  return (kind === 'repro' || kind === 'gate')
    && isCount(pid) && pid > 0
    && isText(token)
    && isTimestamp(startedAt)
    && (ownerEvidence === undefined || typeof ownerEvidence === 'string');
}

function isWorkItem(value: unknown): value is WorkItem {
  if (!isRecord(value)) return false;
  const {
    id, title, contract, ownerId, model, harness, binding, pr, rebases, failedVerdicts, reproAttempts,
    activeRun, createdAt, updatedAt, history, stage, kind, repro, lastGate, lastVerdict,
    gate, verdict, landingPending, landing, stoppedFrom, stop,
  } = value;
  if (![id, title, ownerId].every(isText)
    || (contract !== undefined && typeof contract !== 'string')
    || (model !== undefined && !isText(model))
    || (harness !== undefined && (!isAgentHarness(harness) || classifyTaskModel(model).kind !== 'specified'))
    || !isWorkBinding(binding)
    || (pr !== undefined && (!isCount(pr) || pr <= 0))
    || !isCount(rebases) || !isCount(failedVerdicts) || !isCount(reproAttempts)
    || (activeRun !== undefined && !isWorkActiveRun(activeRun))
    || !isTimestamp(createdAt) || !isTimestamp(updatedAt)
    || !Array.isArray(history) || !history.every((event: unknown) => isWorkEventForItem(event, id, ownerId))
    || (kind !== 'bug' && kind !== 'change')
    || !workStages.has(stage)) {
    return false;
  }
  const task = { id, ownerId, baseSha: binding.baseSha, repro: isReproProof(repro) ? repro : undefined };
  if (!hasValidFixedTests(value, history, task)) return false;
  if (!history.every((event) => event.exception === undefined || isIssuedForTask(event.exception, task))) return false;
  const hasValidFramedProof = kind === 'bug'
    ? isReproProof(repro)
    : (repro === undefined || isReproProof(repro));
  switch (stage) {
    case 'created':
      return kind === 'bug' ? repro === undefined : (repro === undefined || isReproProof(repro));
    case 'base-result-recorded':
      return kind === 'bug' && isReproProof(repro);
    case 'in-progress':
      return hasValidFramedProof
        && (lastGate === undefined || isGateFailure(lastGate, task))
        && (lastVerdict === undefined || (
          isRecord(lastVerdict) && isText(lastVerdict.verifierId)
          && typeof lastVerdict.summary === 'string' && isTimestamp(lastVerdict.at)
        ));
    case 'checks-passed':
      return hasValidFramedProof && isTaskGateProof(gate, task, history);
    case 'review-passed':
      return hasValidFramedProof && isTaskGateProof(gate, task, history) && isWorkVerdictRef(verdict)
        && (landingPending === undefined || (
          isRecord(landingPending)
          && (landingPending.status === 'queued' || landingPending.status === 'pending-auto-merge')
          && isTimestamp(landingPending.at)
        ));
    case 'merged':
      return hasValidFramedProof && isTaskGateProof(gate, task, history) && isWorkVerdictRef(verdict) && isWorkLanding(landing);
    case 'stopped':
      return openWorkStages.has(stoppedFrom)
        && isRecord(stop) && stopReasons.has(stop.reason) && typeof stop.note === 'string' && isTimestamp(stop.at);
    default:
      return false;
  }
}

function decodeWorkEvent(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const from = value.from === 'none' ? 'none' : (decodeWorkStage(value.from) ?? value.from);
  const to = decodeWorkStage(value.to) ?? value.to;
  return { ...value, from, to };
}

function decodeWorkItem(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const stage = decodeWorkStage(value.stage) ?? value.stage;
  const history = Array.isArray(value.history) ? value.history.map(decodeWorkEvent) : value.history;
  const stoppedFrom = value.stoppedFrom === undefined
    ? undefined
    : (decodeWorkStage(value.stoppedFrom) ?? value.stoppedFrom);
  const stop = isRecord(value.stop)
    ? { ...value.stop, reason: decodeStopReason(value.stop.reason) ?? value.stop.reason }
    : value.stop;
  return {
    ...value,
    stage,
    history,
    ...(value.stoppedFrom === undefined ? {} : { stoppedFrom }),
    ...(value.stop === undefined ? {} : { stop }),
  };
}

export function decodeWorkStore(value: unknown): WorkStore | undefined {
  if (!isRecord(value) || !Array.isArray(value.items)) return undefined;
  const decoded = {
    ...value,
    items: value.items.map(decodeWorkItem),
  };
  return isWorkStore(decoded) ? decoded : undefined;
}

export function isWorkStore(value: unknown): value is WorkStore {
  if (!isRecord(value)) return false;
  const { version, updatedAt, nextSeq, items } = value;
  return version === 1
    && isTimestamp(updatedAt)
    && isCount(nextSeq) && nextSeq >= 1
    && Array.isArray(items) && items.every(isWorkItem)
    && validSplitLinks(items as WorkItem[], latestScopeDecision);
}

export function defaultWorkStorePath(stateDir: string): string {
  return join(stateDir, 'work.json');
}

export function workArtifactsDir(stateDir: string, id: string): string {
  return join(stateDir, 'work', id);
}

export function emptyWorkStore(now = new Date().toISOString()): WorkStore {
  return { version: 1, updatedAt: now, nextSeq: 1, items: [] };
}

export async function loadWorkStore(storePath: string): Promise<WorkStore> {
  const data = await readJsonIfExists(storePath);
  if (data === undefined) return emptyWorkStore();
  if (isRecord(data) && typeof data.version === 'number' && data.version !== 1) {
    throw new Error(`Invalid work store: ${storePath} (unsupported version ${data.version})`);
  }
  const decoded = decodeWorkStore(data);
  if (decoded === undefined) {
    throw new Error(`Invalid work store: ${storePath}`);
  }
  return decoded;
}

export interface WorkLockClock {
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export async function acquireWorkLockWithRetry(
  lockDir: string,
  name = 'work',
  timeoutMs = 5000,
  clock?: WorkLockClock,
): Promise<LockHandle> {
  const readNow = clock?.now ?? Date.now;
  const deadline = readNow() + timeoutMs;
  for (;;) {
    const epochBefore = readInProcessLockEpoch(lockDir, name);
    try {
      return await acquireLock(lockDir, name);
    } catch (error) {
      const held = error instanceof Error && error.message.startsWith(`Lock ${name} is held by PID `);
      if (!held || readNow() >= deadline) throw error;
      const sameProcess = error.message.includes(`PID ${process.pid}`);
      if (sameProcess && clock?.sleep === undefined && await waitForInProcessLockRelease(lockDir, name, epochBefore)) {
        continue;
      }
      const remaining = deadline - readNow();
      const jitter = sameProcess ? 1 + Math.floor(Math.random() * 4) : 15 + Math.floor(Math.random() * 25);
      const waitMs = Math.min(remaining, jitter);
      if (waitMs > 0) await (clock?.sleep ?? delay)(waitMs);
    }
  }
}

export async function updateWorkStore<T>(
  storePath: string,
  mutate: (store: WorkStore) => { readonly store: WorkStore; readonly result: T } | Promise<{ readonly store: WorkStore; readonly result: T }>,
  options: { readonly lockTimeoutMs?: number; readonly now?: () => number; readonly sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const lock = await acquireWorkLockWithRetry(dirname(storePath), 'work', options.lockTimeoutMs ?? 5000, options);
  try {
    const current = await loadWorkStore(storePath);
    const { store: next, result } = await mutate(current);
    if (!isWorkStore(next)) throw new Error(`Invalid work store: ${storePath}`);
    if (!isDeepStrictEqual(current, next)) {
      await writeJsonAtomic(storePath, next);
    }
    return result;
  } finally {
    await releaseLock(lock);
  }
}

export function allocateWorkId(store: WorkStore): { readonly id: string; readonly nextSeq: number } {
  let seq = store.nextSeq;
  for (const item of store.items) {
    const parsed = parseTaskId(item.id);
    if (parsed !== undefined && parsed.seq >= seq) {
      seq = parsed.seq + 1;
    }
  }
  return { id: `task-${seq}`, nextSeq: seq + 1 };
}

export function resolveWorkItem(store: WorkStore, rawId: string): WorkItem | undefined {
  const parsed = parseTaskId(rawId);
  if (parsed === undefined) {
    throw new Error(`Invalid task ID "${rawId}". Use task-<n> (or legacy w<n>).`);
  }
  const matches = store.items.filter((entry) => parseTaskId(entry.id)?.seq === parsed.seq);
  if (matches.length > 1) {
    throw new Error(`Ambiguous task ID "${rawId}": store contains conflicting records (${matches.map(({ id }) => id).join(', ')}).`);
  }
  return matches[0];
}

export function isOpenWorkItem(item: WorkItem): item is Extract<WorkItem, { readonly stage: OpenWorkStage }> {
  return item.stage !== 'merged' && item.stage !== 'stopped';
}

export function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    if (error instanceof Error && 'code' in error && error.code === 'EPERM') return true;
    throw error;
  }
}

function coreFields(item: WorkItem) {
  return {
    id: item.id,
    title: item.title,
    ...(item.contract === undefined ? {} : { contract: item.contract }),
    ownerId: item.ownerId,
    ...(item.model === undefined ? {} : { model: item.model }),
    ...(item.harness === undefined ? {} : { harness: item.harness }),
    binding: item.binding,
    ...(item.pr === undefined ? {} : { pr: item.pr }),
    ...(item.splitFrom === undefined ? {} : { splitFrom: item.splitFrom }),
    ...(item.splitInto === undefined ? {} : { splitInto: item.splitInto }),
    rebases: item.rebases,
    failedVerdicts: item.failedVerdicts,
    reproAttempts: item.reproAttempts,
    ...(item.activeRun === undefined ? {} : { activeRun: item.activeRun }),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    history: item.history,
  };
}

function proofFields(
  item: Extract<WorkItem, { readonly stage: 'base-result-recorded' | 'in-progress' | 'checks-passed' | 'review-passed' | 'merged' }>,
): { readonly kind: 'bug'; readonly repro: ReproProof } | { readonly kind: 'change'; readonly repro?: ReproProof } {
  if (item.kind === 'bug') return { kind: 'bug', repro: item.repro };
  return item.repro === undefined ? { kind: 'change' } : { kind: 'change', repro: item.repro };
}

function withoutActiveRun(item: WorkItem): WorkItem {
  if (item.activeRun === undefined) return item;
  const { activeRun: _removed, ...rest } = item;
  return rest as WorkItem;
}

export type RunLiveness = (pid: number, ownerEvidence?: string) => boolean;

const systemOwners = createLockOwners();
const VERIFIED_BOOT = /^v1 [0-9a-f]/;

export function activeRunIsAlive(pid: number, ownerEvidence?: string, owners: LockOwners = systemOwners): boolean {
  return ownerEvidence === undefined ? pidIsAlive(pid) : !owners.isGone(pid, () => ownerEvidence);
}

export function clearStaleActiveRun(item: WorkItem, isAlive: RunLiveness = activeRunIsAlive): WorkItem {
  if (item.activeRun === undefined || isAlive(item.activeRun.pid, item.activeRun.ownerEvidence)) return item;
  return withoutActiveRun(item);
}

export function claimActiveRun(
  item: WorkItem,
  kind: 'repro' | 'gate',
  pid: number,
  token: string,
  now: string,
  isAlive: RunLiveness = activeRunIsAlive,
  owners: LockOwners = systemOwners,
): WorkItem {
  assertWorkNotSplit(item);
  const cleaned = clearStaleActiveRun(item, isAlive);
  if (cleaned.activeRun !== undefined) {
    throw new Error(`${cleaned.id} has an active ${cleaned.activeRun.kind} run (PID ${cleaned.activeRun.pid}).`);
  }
  const ownerEvidence = pid === process.pid ? owners.evidence() : '';
  return {
    ...cleaned,
    activeRun: { kind, pid, token, startedAt: now, ...(VERIFIED_BOOT.test(ownerEvidence) ? { ownerEvidence } : {}) },
    updatedAt: now,
  };
}

export function assertActiveRunToken(item: WorkItem, token: string): void {
  if (item.activeRun?.token !== token) {
    throw new Error(`${item.id} active run state changed concurrently.`);
  }
}

export function clearActiveRun(item: WorkItem): WorkItem {
  return withoutActiveRun(item);
}

export function createWork(input: NewWork, id: string, now: string): WorkItem {
  if (!isText(id)) throw new Error('Task ID must not be empty.');
  if (!isText(input.title)) throw new Error('Task title must not be empty.');
  if (!isText(input.ownerId)) throw new Error('Task owner must not be empty.');
  if (!isWorkBinding(input.binding)) throw new Error(`Invalid task binding for ${id}.`);
  const base = {
    id: id.trim(),
    title: input.title.trim(),
    ...(input.contract === undefined ? {} : { contract: input.contract }),
    ownerId: input.ownerId.trim(),
    ...requireTaskIdentity(input),
    binding: input.binding,
    rebases: 0,
    failedVerdicts: 0,
    reproAttempts: 0,
    createdAt: now,
    updatedAt: now,
    history: [{ at: now, from: 'none' as const, to: 'created' as const, cause: 'add' as const }],
  };
  return input.kind === 'bug'
    ? { ...base, stage: 'created', kind: 'bug' }
    : { ...base, stage: 'created', kind: 'change' };
}

export function applyRepro(item: WorkItem, run: ReproRun, allowPass: boolean, now: string): WorkItem {
  assertWorkNotSplit(item);
  const displayId = formatTaskDisplayId(item.id);
  if (item.stage !== 'created') {
    throw new Error(`Cannot reproduce ${displayId} in stage ${item.stage}. Reproduction is only legal in stage created.`);
  }
  if (hasRegisteredFixedTests(item)) {
    throw new Error(`Fixed tests are already registered for ${displayId} and cannot be replaced.`);
  }
  if (item.kind === 'change' && !allowPass) {
    throw new Error(
      `Cannot record a base command on change task ${displayId} without --accept-passing-base. Run svega task reproduce ${displayId} --accept-passing-base -- <command>.`,
    );
  }
  if (run.workspaceDigest !== undefined && !isWorkspaceDigest(run.workspaceDigest)) {
    throw new Error('Base workspace digest must be a nonzero lowercase SHA-256 digest.');
  }
  if (run.timedOut) {
    throw new Error('The command did not run (timed out). Provide a command that exits on the base revision.');
  }
  if (run.signal !== undefined && run.signal !== null) {
    throw new Error(`The command did not run (signal ${run.signal}). Provide a command that exits on the base revision.`);
  }
  if (run.exitCode === null || run.exitCode === 126 || run.exitCode === 127) {
    throw new Error(`The command did not run (exit ${run.exitCode ?? 127}). Provide a command that runs on the base revision.`);
  }
  if (run.command.length === 0) {
    throw new Error('Base command must not be empty.');
  }
  if ('fixedTests' in run && (item.kind !== 'change' || item.repro !== undefined
    || run.baseSha !== item.binding.baseSha || !isFixedTestBase(run))) {
    throw new Error(
      `Cannot register fixed tests for ${displayId}. A change task needs one valid isolated result on its assigned base and no earlier base result.`,
    );
  }
  const attempts = item.reproAttempts + 1;
  if (item.kind === 'bug') {
    if (run.exitCode === 0 && !allowPass) {
      return { ...item, reproAttempts: attempts, updatedAt: now };
    }
    const proof: ReproProof = {
      command: [...run.command],
      exitCode: run.exitCode,
      stdoutDigest: run.stdoutDigest,
      stderrDigest: run.stderrDigest,
      baseSha: run.baseSha,
      expectation: run.exitCode === 0 ? 'pass' : 'fail',
      isolated: run.isolated,
      durationMs: run.durationMs,
      ranAt: now,
      ...(run.workspaceDigest === undefined ? {} : { workspaceDigest: run.workspaceDigest }),
    };
    const event: WorkEvent = {
      at: now,
      from: 'created',
      to: 'base-result-recorded',
      cause: 'repro',
      ...(proof.expectation === 'pass' ? { note: 'command passed on base (--accept-passing-base)' } : {}),
    };
    return {
      ...coreFields(item),
      stage: 'base-result-recorded',
      kind: 'bug',
      repro: proof,
      reproAttempts: attempts,
      updatedAt: now,
      history: [...item.history, event],
    };
  }
  if (run.exitCode !== 0) {
    return { ...item, reproAttempts: attempts, updatedAt: now };
  }
  const proof: ReproProof = {
    command: [...run.command],
    exitCode: 0,
    stdoutDigest: run.stdoutDigest,
    stderrDigest: run.stderrDigest,
    baseSha: run.baseSha,
    expectation: 'pass',
    isolated: run.isolated,
    durationMs: run.durationMs,
    ranAt: now,
    ...(run.workspaceDigest === undefined ? {} : { workspaceDigest: run.workspaceDigest }),
    ...(run.fixedTests === undefined ? {} : { fixedTests: structuredClone(run.fixedTests) }),
  };
  const event: WorkEvent = {
    at: now, from: 'created', to: 'created', cause: 'repro',
    note: run.fixedTests === undefined ? 'pass' : FIXED_TESTS_NOTE,
  };
  return {
    ...coreFields(item),
    stage: 'created',
    kind: 'change',
    repro: proof,
    reproAttempts: attempts,
    updatedAt: now,
    history: [...item.history, event],
  };
}

export function applyGate(item: WorkItem, outcome: GateOutcome, now: string): WorkItem {
  assertWorkNotSplit(item);
  const displayId = formatTaskDisplayId(item.id);
  if (item.stage !== 'in-progress' && item.stage !== 'checks-passed') {
    const fix = item.stage === 'created' && item.kind === 'bug'
      ? `Run svega task reproduce ${displayId} -- <failing command> first.`
      : item.stage === 'created' || item.stage === 'base-result-recorded'
        ? `Commit changes on ${item.binding.branch} before running svega task run-checks ${displayId}.`
        : item.stage === 'review-passed'
          ? `Run svega task check-merge ${displayId}.`
          : 'Add a new task with svega task add.';
    throw new Error(`Cannot run checks on ${displayId} in stage ${item.stage}. ${fix}`);
  }
  const gateData = outcome.passed ? outcome.proof : outcome.failure;
  if ('runtime' in gateData) {
    if (!Object.hasOwn(gateData, 'runtime')) throw new Error('Gate runtime receipt must be an own field.');
    const runtime = gateData.runtime;
    if (!isGateRuntimeReceipt(runtime)
      || runtime.headSha !== gateData.headSha
      || (outcome.passed && (runtime.baseSha !== outcome.proof.baseSha || runtime.policyHash !== outcome.proof.policyHash))) {
      throw new Error('Gate runtime receipt does not match its gate outcome.');
    }
  }
  const core = coreFields(item);
  const proof = proofFields(item);
  const implementation = snapshotTaskIdentity(item);
  if (outcome.passed) {
    if (!provesFixedTests(item, outcome.proof.fixedTests, outcome.proof.reproRerun)) {
      throw new Error(`Checks on ${displayId} do not match its registered fixed tests.`);
    }
    const event: WorkEvent = {
      at: now, from: item.stage, to: 'checks-passed', cause: 'gate', implementation,
      ...(outcome.proof.runtime === undefined ? {} : { runtime: outcome.proof.runtime }),
    };
    return {
      ...core,
      ...proof,
      stage: 'checks-passed',
      gate: outcome.proof,
      updatedAt: now,
      history: [...item.history, event],
    };
  }
  const event: WorkEvent = {
    at: now,
    from: item.stage,
    to: 'in-progress',
    cause: 'gate',
    implementation,
    ...(outcome.failure.runtime === undefined ? {} : { runtime: outcome.failure.runtime }),
    ...(outcome.reason === undefined ? {} : { note: outcome.reason }),
  };
  return {
    ...core,
    ...proof,
    stage: 'in-progress',
    lastGate: outcome.failure,
    updatedAt: now,
    history: [...item.history, event],
  };
}

function candidateRejectedChange(gate: GateProof, deltaFingerprint: string | undefined): RejectedChange | undefined {
  if (deltaFingerprint === undefined) return undefined;
  const candidate = { headSha: gate.headSha, treeSha: gate.treeSha, deltaFingerprint };
  if (!isRejectedChange(candidate)) throw new TypeError('Invalid delta fingerprint or Git identity.');
  return candidate;
}

export function applyVerdict(item: WorkItem, verdict: WorkVerdictInput, now: string): WorkItem {
  const displayId = formatTaskDisplayId(item.id);
  if (item.stage !== 'checks-passed') {
    const fix = item.stage === 'created' && item.kind === 'bug'
      ? `Run svega task reproduce ${displayId} -- <failing command> first.`
      : item.stage === 'review-passed'
        ? `Run svega task check-merge ${displayId}.`
        : item.stage === 'merged' || item.stage === 'stopped'
          ? 'Add a new task with svega task add.'
          : `Run svega task run-checks ${displayId} first.`;
    throw new Error(`Cannot record review on ${displayId} in stage ${item.stage}. ${fix}`);
  }
  if (!validateReviewScope(item, verdict)) {
    throw new Error(`Review scope decision is missing or invalid for ${displayId}.`);
  }
  if (verdict.verifierId.trim() === item.ownerId.trim()) {
    throw new Error(`Reviewer must differ from the owner (${item.ownerId}).`);
  }
  const candidate = candidateRejectedChange(item.gate, verdict.deltaFingerprint);
  const rejectedFields = candidate === undefined ? {} : { rejectedChange: candidate };
  const core = coreFields(item);
  const proof = proofFields(item);
  const implementation = snapshotTaskIdentity(item);
  const scopeDecision = verdict.scopeDecision === undefined ? undefined : {
    target: {
      taskId: verdict.scopeDecision.target.taskId,
      ownerId: verdict.scopeDecision.target.ownerId,
      baseSha: verdict.scopeDecision.target.baseSha,
      headSha: verdict.scopeDecision.target.headSha,
      policyHash: verdict.scopeDecision.target.policyHash,
      maxDiffLines: verdict.scopeDecision.target.maxDiffLines,
      changedLineCount: verdict.scopeDecision.target.changedLineCount,
      ranAt: verdict.scopeDecision.target.ranAt,
    },
    verifierId: verdict.scopeDecision.verifierId.trim(),
    decision: verdict.scopeDecision.decision,
    reason: verdict.scopeDecision.reason.trim(),
  };
  if (verdict.decision === 'fail') {
    const failedVerdicts = item.failedVerdicts + 1;
    if (failedVerdicts >= 3) {
      const event: WorkEvent = {
        at: now, from: 'checks-passed', to: 'stopped', cause: 'verdict', note: 'retry-limit-reached', implementation,
        ...(scopeDecision === undefined ? {} : { scopeDecision }),
        ...rejectedFields,
      };
      return {
        ...core,
        stage: 'stopped',
        kind: item.kind,
        failedVerdicts,
        stoppedFrom: 'checks-passed',
        stop: { reason: 'retry-limit-reached', note: verdict.summary, at: now },
        updatedAt: now,
        history: [...item.history, event],
      };
    }
    const event: WorkEvent = {
      at: now, from: 'checks-passed', to: 'in-progress', cause: 'verdict', note: verdict.summary, implementation,
      ...(scopeDecision === undefined ? {} : { scopeDecision }),
      ...rejectedFields,
    };
    return {
      ...core,
      ...proof,
      stage: 'in-progress',
      failedVerdicts,
      lastVerdict: { verifierId: verdict.verifierId.trim(), summary: verdict.summary, at: now },
      updatedAt: now,
      history: [...item.history, event],
    };
  }
  if (verdict.headSha !== item.gate.headSha) {
    throw new Error(`Checks are stale. Run svega task run-checks ${displayId}.`);
  }
  const rejectedChanges = item.history.flatMap((event) =>
    event.rejectedChange === undefined ? [] : [event.rejectedChange]);
  if (rejectedChanges.length > 0) {
    if (candidate === undefined) {
      throw new Error('A valid delta fingerprint is required after a rejected review.');
    }
    if (rejectedChanges.some((rejected) => matchesRejectedChange(candidate, rejected))) {
      throw new Error('This change was already rejected. Modify the change and run checks again.');
    }
  }
  const ref: WorkVerdictRef = {
    prRef: verdict.prRef,
    verifierId: verdict.verifierId.trim(),
    decision: verdict.decision,
    headSha: verdict.headSha,
    patchId: verdict.patchId,
    recordedAt: verdict.recordedAt,
  };
  const event: WorkEvent = {
    at: now, from: 'checks-passed', to: 'review-passed', cause: 'verdict', implementation,
    ...(verdict.approvalId === undefined ? {} : { approvalId: verdict.approvalId }),
    ...(scopeDecision === undefined ? {} : { scopeDecision }),
  };
  return {
    ...core,
    ...proof,
    stage: 'review-passed',
    gate: item.gate,
    verdict: ref,
    updatedAt: now,
    history: [...item.history, event],
  };
}

export function applyLanding(item: WorkItem, landing: WorkLanding, now: string): WorkItem {
  const displayId = formatTaskDisplayId(item.id);
  if (item.stage !== 'review-passed') {
    const fix = item.stage === 'checks-passed'
      ? `Run svega task record-review ${displayId} first.`
      : item.stage === 'in-progress'
        ? `Run svega task run-checks ${displayId}, then svega task record-review ${displayId}.`
        : item.stage === 'created' && item.kind === 'bug'
          ? `Run svega task reproduce ${displayId} -- <failing command> first.`
          : item.stage === 'merged' || item.stage === 'stopped'
            ? 'Add a new task with svega task add.'
            : `Commit changes and run svega task run-checks ${displayId}.`;
    throw new Error(`Cannot merge ${displayId} in stage ${item.stage}. ${fix}`);
  }
  const core = coreFields(item);
  const proof = proofFields(item);
  const event: WorkEvent = { at: now, from: 'review-passed', to: 'merged', cause: 'land' };
  return {
    ...core,
    ...proof,
    ...(landing.prNumber > 0 ? { pr: landing.prNumber } : {}),
    stage: 'merged',
    gate: item.gate,
    verdict: item.verdict,
    landing,
    updatedAt: now,
    history: [...item.history, event],
  };
}

export function markLandingPending(
  item: WorkItem,
  status: 'queued' | 'pending-auto-merge',
  now: string,
): WorkItem {
  const displayId = formatTaskDisplayId(item.id);
  if (item.stage !== 'review-passed') {
    const fix = item.stage === 'checks-passed'
      ? `Run svega task record-review ${displayId} first.`
      : `Move ${displayId} to review-passed before merging.`;
    throw new Error(`Cannot mark merge pending on ${displayId} in stage ${item.stage}. ${fix}`);
  }
  return {
    ...item,
    landingPending: { status, at: now },
    updatedAt: now,
  };
}

export function stopWork(item: WorkItem, reason: StopTheLineReason, note: string, now: string): WorkItem {
  const displayId = formatTaskDisplayId(item.id);
  if (!isOpenWorkItem(item)) {
    throw new Error(`Cannot stop ${displayId} in terminal stage ${item.stage}. Add a new task with svega task add.`);
  }
  const trimmed = note.trim();
  if ((reason === 'high-risk' || reason === 'user-requested-stop') && !trimmed) {
    throw new Error(`Stop reason ${reason} requires --note.`);
  }
  const event: WorkEvent = {
    at: now,
    from: item.stage,
    to: 'stopped',
    cause: 'stop',
    note: trimmed ? `${reason}: ${trimmed}` : reason,
  };
  return {
    ...coreFields(clearActiveRun(item)),
    stage: 'stopped',
    kind: item.kind,
    stoppedFrom: item.stage,
    stop: { reason, note: trimmed, at: now },
    updatedAt: now,
    history: [...item.history, event],
  };
}

function staleCheckNote(gate: GateProof, seen: WorkObservation, now: string): string | undefined {
  if (seen.branchHeadSha !== undefined && seen.branchHeadSha !== gate.headSha) return 'checks stale';
  const { exception } = gate;
  if (exception === undefined) return undefined;
  const merged = seen.remote.available ? seen.remote.pr?.state === 'merged' : seen.headIsAncestorOfTrunk === true;
  if (merged) return undefined;
  const time = Date.parse(now);
  if (!(time >= Date.parse(exception.signedAt) && time < Date.parse(exception.expiresAt))) {
    return 'Policy exception is expired or not yet valid. Run new checks.';
  }
  if (seen.exceptionBaseUnproven === true) return 'The policy exception comparison base could not be proven. Run new checks.';
  return seen.exceptionUnconfirmed === true
    ? 'The policy exception could not be confirmed under the current policy and root authorization. Run new checks.'
    : undefined;
}

export function reconcile(
  item: WorkItem,
  seen: WorkObservation,
  now: string,
): { readonly item: WorkItem; readonly changes: readonly WorkEvent[] } {
  if (!isOpenWorkItem(item)) return { item, changes: [] };
  let current: WorkItem = item;
  const changes: WorkEvent[] = [];

  for (let pass = 0; pass < 8; pass++) {
    let mutated = false;

    if (current.pr === undefined && seen.remote.available && seen.remote.pr !== undefined) {
      current = { ...current, pr: seen.remote.pr.number, updatedAt: now };
      mutated = true;
    }

    if (
      ((current.stage === 'created' && current.kind === 'change') || current.stage === 'base-result-recorded')
      && seen.branchHeadSha !== undefined
      && seen.branchHeadSha !== current.binding.baseSha
    ) {
      const event: WorkEvent = { at: now, from: current.stage, to: 'in-progress', cause: 'observed' };
      const nextProof: { readonly kind: 'bug'; readonly repro: ReproProof } | { readonly kind: 'change'; readonly repro?: ReproProof } =
        current.stage === 'base-result-recorded'
          ? { kind: 'bug', repro: current.repro }
          : current.repro === undefined
            ? { kind: 'change' }
            : { kind: 'change', repro: current.repro };
      current = {
        ...coreFields(current),
        ...nextProof,
        stage: 'in-progress',
        updatedAt: now,
        history: [...current.history, event],
      };
      changes.push(event);
      mutated = true;
      continue;
    }

    const staleNote = current.stage === 'checks-passed' ? staleCheckNote(current.gate, seen, now) : undefined;
    if (current.stage === 'checks-passed' && staleNote !== undefined) {
      const event: WorkEvent = { at: now, from: 'checks-passed', to: 'in-progress', cause: 'observed', note: staleNote };
      current = {
        ...coreFields(current),
        ...proofFields(current),
        stage: 'in-progress',
        updatedAt: now,
        history: [...current.history, event],
      };
      changes.push(event);
      mutated = true;
      continue;
    }

    if (current.stage === 'review-passed') {
      if (seen.remote.available && seen.remote.pr?.state === 'merged') {
        const pr = seen.remote.pr;
        const landing: WorkLanding = {
          prNumber: pr.number,
          mode: 'full',
          source: 'github',
          ...(pr.mergeCommitSha === undefined ? {} : { mergeCommitSha: pr.mergeCommitSha }),
          mergedAt: pr.mergedAt ?? now,
        };
        const event: WorkEvent = { at: now, from: 'review-passed', to: 'merged', cause: 'observed' };
        current = {
          ...coreFields(current),
          ...proofFields(current),
          pr: pr.number,
          stage: 'merged',
          gate: current.gate,
          verdict: current.verdict,
          landing,
          updatedAt: now,
          history: [...current.history, event],
        };
        changes.push(event);
        mutated = true;
        break;
      }

      if (seen.headIsAncestorOfTrunk === true && !seen.remote.available) {
        const landing: WorkLanding = {
          prNumber: current.pr ?? 0,
          mode: 'full',
          source: 'local-git',
          mergedAt: now,
        };
        const event: WorkEvent = { at: now, from: 'review-passed', to: 'merged', cause: 'observed' };
        current = {
          ...coreFields(current),
          ...proofFields(current),
          stage: 'merged',
          gate: current.gate,
          verdict: current.verdict,
          landing,
          updatedAt: now,
          history: [...current.history, event],
        };
        changes.push(event);
        mutated = true;
        break;
      }

      if (
        Object.hasOwn(current.gate, 'scopeReview')
        && (
          !reviewScopeAllowsLanding(current)
          || (seen.branchHeadSha !== undefined && seen.branchHeadSha !== current.gate.headSha)
        )
      ) {
        const event: WorkEvent = {
          at: now,
          from: 'review-passed',
          to: 'in-progress',
          cause: 'observed',
          note: 'scope review stale',
        };
        current = {
          ...coreFields(current),
          ...proofFields(current),
          stage: 'in-progress',
          updatedAt: now,
          history: [...current.history, event],
        };
        changes.push(event);
        mutated = true;
        continue;
      }

      if (seen.verdictValid !== undefined) {
        if (!seen.verdictValid.valid) {
          const event: WorkEvent = {
            at: now,
            from: 'review-passed',
            to: 'in-progress',
            cause: 'observed',
            note: seen.verdictValid.reason,
          };
          current = {
            ...coreFields(current),
            ...proofFields(current),
            stage: 'in-progress',
            updatedAt: now,
            history: [...current.history, event],
          };
          changes.push(event);
          mutated = true;
          continue;
        }
        if (
          seen.verdictValid.carriedByPatchId
          && seen.branchHeadSha !== undefined
          && seen.branchHeadSha !== current.verdict.headSha
        ) {
          current = {
            ...current,
            rebases: current.rebases + 1,
            verdict: { ...current.verdict, headSha: seen.branchHeadSha },
            updatedAt: now,
          };
          mutated = true;
          continue;
        }
      }
    }

    if (!mutated) break;
  }

  return { item: current, changes };
}

function elapsedHours(sinceIso: string, nowIso: string): number {
  const diff = Date.parse(nowIso) - Date.parse(sinceIso);
  return Number.isFinite(diff) && diff > 0 ? diff / 3_600_000 : 0;
}

export function stuckFindings(item: WorkItem, seen: WorkObservation, now: string): readonly string[] {
  if (!isOpenWorkItem(item)) return [];
  const findings: string[] = [];

  if (
    item.stage === 'created'
    && item.kind === 'bug'
    && seen.branchHeadSha !== undefined
    && seen.branchHeadSha !== item.binding.baseSha
  ) {
    findings.push('commits before base reproduction');
  }

  const hours = elapsedHours(item.updatedAt, now);
  if (
    (item.stage === 'created' || item.stage === 'base-result-recorded' || item.stage === 'in-progress')
    && hours >= 24
  ) {
    findings.push(`no commits for ${Math.floor(hours)}h`);
  }
  if (item.stage === 'checks-passed' && hours >= 4) {
    findings.push(`waiting for reviewer ${Math.floor(hours)}h`);
  }
  if (item.stage === 'review-passed' && item.landingPending === undefined && hours >= 4) {
    findings.push('review passed, not merged');
  }
  if (seen.remote.available && seen.remote.pr?.ci === 'failing') {
    findings.push('CI failing');
  }
  if (seen.remote.available && seen.remote.pr?.state === 'closed') {
    findings.push('PR closed unmerged');
  }
  if (!seen.worktreeExists) {
    findings.push('worktree missing');
  } else if (seen.branchHeadSha === undefined) {
    findings.push('branch missing');
  }
  if (item.kind === 'bug' && 'repro' in item && item.repro.expectation === 'pass') {
    findings.push('command passed on base');
  }

  return findings;
}

const EXCEPTION_REVIEW_WARNING = 'The exception signer cannot review this task, and exception approval alone is not sufficient.';

function openException(item: WorkItem): ExceptionReceipt | undefined {
  return item.stage === 'checks-passed' || item.stage === 'review-passed' ? item.gate.exception : undefined;
}

function reviewerExceptionLines(gate: GateProof, shownText: string): readonly string[] {
  if (gate.exception === undefined) return [];
  return [
    EXCEPTION_REVIEW_WARNING,
    ...(hasExceptionSummary(shownText, gate.exception) ? [] : [exceptionSummary(gate.exception)]),
  ];
}

function formatCommandArgv(argv: readonly string[]): string {
  return argv.map((part) => (/[\s"'$`\\]/.test(part) ? JSON.stringify(part) : part)).join(' ');
}

export function verifierKickoff(
  item: Extract<WorkItem, { readonly stage: 'checks-passed' }>,
  context: { readonly svegaRoot: string; readonly verifySurface?: string },
): string {
  const displayId = formatTaskDisplayId(item.id);
  const workerPath = pathApiFor(context.svegaRoot).join(context.svegaRoot, 'skills', 'svega', 'worker.md');
  const reproLine = 'repro' in item && item.repro !== undefined
    ? item.repro.expectation === 'pass'
      ? `Base command (--accept-passing-base): \`${formatCommandArgv(item.repro.command)}\` exited ${item.repro.exitCode} on base and 0 on head.`
      : `Reproduction: \`${formatCommandArgv(item.repro.command)}\` exited ${item.repro.exitCode} on base and 0 on head.`
    : 'Base command: none recorded.';
  const lines = [
    `Read ${workerPath} before anything else.`,
    `You are the independent reviewer for ${formatTaskLabel(item)} (${item.kind}).`,
    `Worktree: ${item.binding.worktreeRoot}   Branch: ${item.binding.branch}   Head: ${item.gate.headSha}   Base: ${item.gate.baseSha}`,
    `Expected result: ${item.contract ?? 'none recorded'}`,
    reproLine,
    `Checks: ${item.gate.summary}`,
    ...reviewerExceptionLines(item.gate, item.gate.summary),
    ...((item.gate.modelWarnings?.length ?? 0) > 0
      ? [`Model warnings: ${(item.gate.modelWarnings ?? []).join('; ')}`]
      : []),
    ...(context.verifySurface === undefined ? [] : [`What to test: ${context.verifySurface}`]),
    `Inspect \`git diff ${item.gate.baseSha}...${item.gate.headSha}\` and exercise the behavior yourself. Do not rely on the implementer's account.`,
    'When done, run one of:',
    `  svega task record-review ${displayId} --pass --by <your-id> --evidence "<what you ran and saw>"`,
    `  svega task record-review ${displayId} --pass-with-notes --by <your-id> --evidence "<...>" --summary "<notes>"`,
    `  svega task record-review ${displayId} --fail --by <your-id> --evidence "<...>" --summary "<what is wrong>"`,
  ];
  return lines.join('\n');
}

export function builderKickoff(
  item: Extract<WorkItem, { readonly stage: 'created' | 'base-result-recorded' | 'in-progress' }>,
  context: { readonly svegaRoot: string },
): string {
  const displayId = formatTaskDisplayId(item.id);
  const workerPath = pathApiFor(context.svegaRoot).join(context.svegaRoot, 'skills', 'svega', 'worker.md');
  const lines = [
    `Read ${workerPath} before anything else.`,
    `You are the implementer for ${formatTaskLabel(item)} (${item.kind}).`,
    `Worktree: ${item.binding.worktreeRoot}   Branch: ${item.binding.branch}   Base: ${item.binding.baseSha}`,
    `Expected result: ${item.contract ?? 'none recorded'}`,
  ];
  if (item.stage === 'created' && item.kind === 'bug') {
    lines.push(`First reproduce the failure on the base revision: svega task reproduce ${displayId} -- <failing command>`);
  } else if (item.stage === 'base-result-recorded') {
    const label = item.repro.expectation === 'pass' ? 'Base command' : 'Reproduction';
    lines.push(`${label}: \`${formatCommandArgv(item.repro.command)}\` (exited ${item.repro.exitCode} on base).`);
    lines.push(`Commit the fix on ${item.binding.branch}, then run svega task run-checks ${displayId}.`);
  } else if (item.stage === 'in-progress' && item.lastVerdict !== undefined) {
    lines.push(`Previous reviewer (${item.lastVerdict.verifierId}) reported: ${item.lastVerdict.summary}`);
    lines.push(`Address every finding, commit on ${item.binding.branch}, then run svega task run-checks ${displayId}.`);
  } else {
    lines.push(`Implement the change and commit on ${item.binding.branch}, then run svega task run-checks ${displayId}.`);
  }
  return lines.join('\n');
}

const PINNED_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export function nextAction(item: WorkItem, seen: WorkObservation, context: NextContext): WorkNext {
  const displayId = formatTaskDisplayId(item.id);
  const stageLabel = formatTaskStageLabel(item);
  switch (item.stage) {
    case 'created':
      if (item.kind === 'bug') {
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'owner',
          action: 'reproduce the failure on the base revision before editing',
          command: `svega task reproduce ${displayId} -- <failing command>`,
          kickoff: builderKickoff(item, context),
        };
      }
      return {
        id: item.id,
        title: item.title,
        stage: item.stage,
        stageLabel,
        actor: 'owner',
        action: `commit changes on ${item.binding.branch} in ${item.binding.worktreeRoot}`,
        kickoff: builderKickoff(item, context),
      };
    case 'base-result-recorded':
      return {
        id: item.id,
        title: item.title,
        stage: item.stage,
        stageLabel,
        actor: 'owner',
        action: `commit the fix on ${item.binding.branch} in ${item.binding.worktreeRoot}`,
        kickoff: builderKickoff(item, context),
      };
    case 'in-progress':
      if (needsWorkSplit(item)) {
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'none',
          action: `hold ${displayId} after an independent split review; define separate child contracts before continuing`,
        };
      }
      if (item.lastVerdict !== undefined) {
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'owner',
          action: item.failedVerdicts >= 2
            ? `challenge the premise, close the contract, or split ${displayId} after ${item.failedVerdicts} failed reviews (${item.lastVerdict.summary}), then run svega task run-checks ${displayId}`
            : `address reviewer feedback (${item.lastVerdict.summary}), then run svega task run-checks ${displayId}`,
          command: `svega task run-checks ${displayId}`,
          kickoff: builderKickoff(item, context),
        };
      }
      if (item.lastGate !== undefined) {
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'owner',
          action: `fix ${item.lastGate.failing.join(', ')}, then run svega task run-checks ${displayId}`,
          command: `svega task run-checks ${displayId}`,
        };
      }
      if (seen.clean === false) {
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'owner',
          action: `commit uncommitted changes in ${item.binding.worktreeRoot}, then run svega task run-checks ${displayId}`,
          command: `svega task run-checks ${displayId}`,
        };
      }
      return {
        id: item.id,
        title: item.title,
        stage: item.stage,
        stageLabel,
        actor: 'owner',
        action: `run checks on ${displayId}`,
        command: `svega task run-checks ${displayId}`,
      };
    case 'checks-passed':
      return {
        id: item.id,
        title: item.title,
        stage: item.stage,
        stageLabel,
        actor: 'verifier',
        action: `independently review ${displayId} (not ${item.ownerId})`,
        command: `svega task record-review ${displayId} --pass --by <reviewer-id> --evidence "<observed result>"`,
        kickoff: verifierKickoff(item, context),
      };
    case 'review-passed': {
      if (item.landingPending !== undefined) {
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'none',
          action: `wait for merge (${item.landingPending.status})`,
          command: 'svega task status',
        };
      }
      const hasPr = item.pr !== undefined || (seen.remote.available && seen.remote.pr !== undefined);
      if (!hasPr) {
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'owner',
          action: `open a pull request for ${item.binding.branch}`,
          command: `gh pr create --head ${item.binding.branch}`,
        };
      }
      if ('impactError' in context) {
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'none',
          action: `hold merge: trunk impact could not be computed (${formatTrunkImpactError(context.impactError)})`,
        };
      }
      if (context.landingAction === 'rebase-required') {
        const trunk = context.trunkRef ?? item.binding.baseRef;
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'owner',
          action: `rebase onto ${trunk} in ${item.binding.worktreeRoot}, then run svega task run-checks ${displayId}`,
          command: `git rebase ${trunk}`,
        };
      }
      if (context.landingAction === 'hold-third-rebase') {
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'none',
          action: 'third rebase requires a decision',
          command: `svega task stop ${displayId} --reason user-requested-stop --note "third rebase"`,
        };
      }
      if (context.landingAction === 'blocked-unverified-loosening') {
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'none',
          action: 'approve weakened checks before merging',
          command: `svega pr approve-rule-change --pr ${item.verdict.prRef}`,
        };
      }
      if (context.landingAction === 'blocked-no-verdict') {
        const trunk = context.trunkRef ?? item.binding.baseRef;
        const latestBase = PINNED_COMMIT.test(trunk) ? 'PR base' : trunk;
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'verifier',
          action: [
            `request a fresh independent review of ${displayId} against the latest ${latestBase} (not ${item.ownerId}); no recorded review applies to the current change`,
            ...reviewerExceptionLines(item.gate, ''),
          ].join('\n  '),
        };
      }
      if (context.landingAction === 'check-merge-result') {
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'owner',
          action: 'check merge result against target branch before merging',
          command: `svega task check-merge ${displayId}`,
        };
      }
      const requiredCi = context.requiredCi;
      const validCi = requiredCi !== undefined && isRequiredCiVerdict(requiredCi);
      const ciHold = validCi ? mergeHold(requiredCi, context.landingAction) : undefined;
      if (context.landingAction !== 'merge' || !validCi || ciHold !== undefined) {
        const mergeHoldReason = requiredCi === undefined
          ? 'required CI verdict was not supplied'
          : !validCi
            ? 'required CI verdict is invalid'
            : formatMergeHold(ciHold ?? { kind: 'impact-unresolved', impact: 'not-evaluated' });
        return {
          id: item.id,
          title: item.title,
          stage: item.stage,
          stageLabel,
          actor: 'none',
          action: `hold merge: ${mergeHoldReason}`,
          command: `svega task check-merge ${displayId}`,
        };
      }
      return {
        id: item.id,
        title: item.title,
        stage: item.stage,
        stageLabel,
        actor: 'lander',
        action: `merge ${displayId}`,
        command: `svega task merge ${displayId}`,
      };
    }
    case 'merged':
      return {
        id: item.id,
        title: item.title,
        stage: item.stage,
        stageLabel,
        actor: 'none',
        action: stageLabel,
        command: 'svega task status',
      };
    case 'stopped':
      return {
        id: item.id,
        title: item.title,
        stage: item.stage,
        stageLabel,
        actor: 'none',
        action: `stopped (${item.stop.reason})`,
        command: 'svega task status',
      };
  }
}

export function computeWorkMetrics(items: readonly WorkItem[], _now: string): WorkMetrics {
  const byStage: Record<WorkStage, number> = {
    created: 0,
    'base-result-recorded': 0,
    'in-progress': 0,
    'checks-passed': 0,
    'review-passed': 0,
    merged: 0,
    stopped: 0,
  };
  let openCount = 0;
  let firstPassVerified = 0;
  let totalVerifiedOrMerged = 0;
  let strongReproCount = 0;
  let totalBugsPastFramed = 0;
  let staleGateCount = 0;
  const durations: number[] = [];

  for (const item of items) {
    byStage[item.stage]++;
    if (isOpenWorkItem(item)) openCount++;
    if (item.stage === 'review-passed' || item.stage === 'merged') {
      totalVerifiedOrMerged++;
      if (item.failedVerdicts === 0) firstPassVerified++;
    }
    if (item.kind === 'bug' && item.stage !== 'created' && item.stage !== 'stopped') {
      totalBugsPastFramed++;
      if (item.repro.expectation === 'fail') strongReproCount++;
    }
    if (item.stage === 'merged') {
      const start = Date.parse(item.history[0]?.at ?? item.createdAt);
      const end = Date.parse(item.landing.mergedAt);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        durations.push(end - start);
      }
    }
    for (const event of item.history) {
      if (event.from === 'checks-passed' && event.to === 'in-progress' && event.cause === 'observed') {
        staleGateCount++;
      }
    }
  }

  durations.sort((left, right) => left - right);
  const mid = Math.floor(durations.length / 2);
  const medianFramedToMergedMs = durations.length === 0
    ? undefined
    : durations.length % 2 === 1
      ? durations[mid]
      : ((durations[mid - 1] ?? 0) + (durations[mid] ?? 0)) / 2;

  return {
    byStage,
    openCount,
    mergedCount: byStage.merged,
    stoppedCount: byStage.stopped,
    firstPassVerified,
    totalVerifiedOrMerged,
    ...(totalVerifiedOrMerged === 0 ? {} : { firstPassVerifyRate: firstPassVerified / totalVerifiedOrMerged }),
    strongReproCount,
    totalBugsPastFramed,
    ...(medianFramedToMergedMs === undefined ? {} : { medianFramedToMergedMs }),
    staleGateCount,
  };
}

function formatAge(sinceIso: string, nowIso: string): string {
  const ms = Math.max(0, Date.parse(nowIso) - Date.parse(sinceIso));
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function formatDurationMs(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export function formatWorkStatusText(input: {
  readonly items: readonly WorkItem[];
  readonly observations: Readonly<Record<string, WorkObservation>>;
  readonly changes: readonly { readonly id: string; readonly event: WorkEvent }[];
  readonly stuck: Readonly<Record<string, readonly string[]>>;
  readonly recurring: readonly MistakeClass[];
  readonly metrics: WorkMetrics;
  readonly remote: WorkRemoteObservation;
  readonly legacyFleetOpenCount: number;
  readonly now: string;
}): string {
  const lines: string[] = [];
  const itemsById = new Map(input.items.map((item) => [item.id, item] as const));
  for (const { id, event } of input.changes) {
    const item = itemsById.get(id);
    const toLabel = item !== undefined && item.stage === event.to
      ? formatTaskStageLabel(item)
      : formatTaskStageLabel(event.to);
    const fromLabel = event.from === 'none' ? 'none' : formatTaskStageLabel(event.from);
    const suffix = event.note ? ` (${event.note})` : '';
    lines.push(`${formatTaskDisplayId(id)} ${fromLabel} → ${toLabel}${suffix}`);
  }
  const open = input.items.filter(isOpenWorkItem);
  if (open.length === 0) {
    lines.push('No open tasks.');
  } else {
    const rows = open.map((item) => {
      const seen = input.observations[item.id];
      const prNum = item.pr !== undefined && item.pr > 0
        ? item.pr
        : seen?.remote.available && seen.remote.pr !== undefined && seen.remote.pr.number > 0
          ? seen.remote.pr.number
          : undefined;
      const pr = prNum !== undefined ? `#${prNum}` : '-';
      const ci = seen?.remote.available && seen.remote.pr !== undefined ? seen.remote.pr.ci : '-';
      const age = formatAge(item.updatedAt, input.now);
      const itemStuck = input.stuck[item.id] ?? [];
      const progress = itemStuck.length > 0
        ? `stuck: ${itemStuck.join('; ')}`
        : item.stage === 'checks-passed'
          ? 'waiting for reviewer'
          : item.stage === 'review-passed' && item.landingPending !== undefined
            ? item.landingPending.status
            : '-';
      const exception = openException(item);
      const note = exception === undefined
        ? progress
        : ['policy exception', ...(progress === '-' ? [] : [progress])].join('; ');
      return [
        formatTaskLabel(item),
        formatTaskStageLabel(item),
        item.kind,
        item.ownerId,
        item.binding.branch,
        pr,
        ci,
        age,
        note,
      ] as const;
    });
    const headers = ['TASK', 'STAGE', 'KIND', 'OWNER', 'BRANCH', 'PR', 'CI', 'AGE', 'NOTE'] as const;
    const widths = headers.map((header, index) => Math.max(
      header.length,
      ...rows.map((row) => (row[index] ?? '').length),
    ));
    const formatRow = (cols: readonly string[]) => cols.map((col, index) =>
      index === cols.length - 1 ? col : col.padEnd((widths[index] ?? col.length) + 2)).join('');
    lines.push(formatRow(headers));
    for (const [index, item] of open.entries()) {
      lines.push(formatRow(rows[index] ?? []));
      const exception = openException(item);
      if (exception !== undefined) lines.push(`  ${formatTaskDisplayId(item.id)} ${exceptionSummary(exception)}`);
    }
  }

  lines.push('');
  const topRecurring = [...input.recurring].sort((left, right) => right.count - left.count).slice(0, 3);
  if (topRecurring.length > 0) {
    const summary = topRecurring.map(({ id, count }) => `${id} ×${count}`).join(', ');
    lines.push(`Recurring: ${summary}   (svega pack find-recurring-issues)`);
  }

  const { metrics } = input;
  const metricParts = [
    `Open ${metrics.openCount}`,
    `merged ${metrics.mergedCount}`,
    `stopped ${metrics.stoppedCount}`,
  ];
  if (metrics.firstPassVerifyRate !== undefined) {
    metricParts.push(
      `passed on first attempt ${metrics.firstPassVerified}/${metrics.totalVerifiedOrMerged} (${Math.round(metrics.firstPassVerifyRate * 100)}%)`,
    );
  }
  if (metrics.totalBugsPastFramed > 0) {
    metricParts.push(`base failure recorded ${metrics.strongReproCount} of ${metrics.totalBugsPastFramed} eligible bugs`);
  }
  if (metrics.medianFramedToMergedMs !== undefined) {
    metricParts.push(`median created→merged ${formatDurationMs(metrics.medianFramedToMergedMs)}`);
  }
  lines.push(metricParts.join(' · '));

  if (input.legacyFleetOpenCount > 0) {
    const plural = input.legacyFleetOpenCount === 1 ? 'record' : 'records';
    lines.push(`${input.legacyFleetOpenCount} existing parallel-task ${plural} (svega parallel-tasks refresh)`);
  }
  if (!input.remote.available) {
    lines.push(`Remote: unavailable (${input.remote.reason}); showing local refs only`);
  }
  lines.push(open.length > 0 ? 'next: svega task next' : 'next: svega task add "<title>"');
  return lines.join('\n');
}

export function formatWorkNextText(actions: readonly WorkNext[]): string {
  if (actions.length === 0) {
    return 'No open tasks.\nnext: svega task add "<title>"';
  }
  const blocks = actions.map((entry) => {
    const label = entry.stageLabel ?? formatTaskStageLabel(entry.stage);
    const lines = [
      `${formatTaskDisplayId(entry.id)}  ${entry.title} [${label}] ${entry.actor}`,
      `  ${entry.action}`,
      ...(entry.command === undefined ? [] : [`  ${entry.command}`]),
      ...(entry.kickoff === undefined ? [] : ['', entry.kickoff]),
    ];
    return lines.join('\n');
  });
  const firstCommand = actions.find((entry) => entry.command !== undefined)?.command ?? 'svega task status';
  return `${blocks.join('\n\n')}\n\nnext: ${firstCommand}`;
}
