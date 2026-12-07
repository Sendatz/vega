import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type {
  GateFailure,
  GateProof,
  LandingAction,
  MistakeClass,
  OpenWorkStage,
  ReproProof,
  StopTheLineReason,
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
import { readJsonIfExists, writeJsonAtomic } from './cache.js';
import { acquireLock, releaseLock } from './lock.js';
import type { LockHandle } from './lock.js';

export interface NewWork {
  readonly title: string;
  readonly kind: WorkKind;
  readonly contract?: string;
  readonly ownerId: string;
  readonly model?: string;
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
    }
  | {
      readonly decision: 'fail';
      readonly verifierId: string;
      readonly summary: string;
    };

export interface NextContext {
  readonly svegaRoot: string;
  readonly trunkRef?: string;
  readonly verifySurface?: string;
  readonly landingAction?: LandingAction;
}

const workStages: ReadonlySet<unknown> = new Set<WorkStage>([
  'framed', 'repro-verified', 'building', 'gated', 'verified', 'merged', 'stopped',
]);
const openWorkStages: ReadonlySet<unknown> = new Set<OpenWorkStage>([
  'framed', 'repro-verified', 'building', 'gated', 'verified',
]);
const stopReasons: ReadonlySet<unknown> = new Set<StopTheLineReason>([
  'not-reproduced', 'expected-behavior', 'high-risk', 'operator-hold', 'max-retries',
]);
const eventCauses: ReadonlySet<unknown> = new Set<WorkEvent['cause']>([
  'add', 'repro', 'gate', 'verdict', 'land', 'stop', 'observed',
]);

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

function isReproProof(value: unknown): value is ReproProof {
  if (!isRecord(value)) return false;
  const { command, exitCode, stdoutDigest, stderrDigest, baseSha, expectation, isolated, durationMs, ranAt } = value;
  return Array.isArray(command) && command.length > 0 && command.every((part) => typeof part === 'string')
    && typeof exitCode === 'number' && Number.isSafeInteger(exitCode)
    && [stdoutDigest, stderrDigest, baseSha].every(isText)
    && (expectation === 'fail' || expectation === 'pass')
    && typeof isolated === 'boolean'
    && isNonnegative(durationMs)
    && isTimestamp(ranAt);
}

function isGateProof(value: unknown): value is GateProof {
  if (!isRecord(value)) return false;
  const { headSha, treeSha, baseSha, policyHash, summary, checks, testMode, reproRerun, ranAt } = value;
  const validChecks = Array.isArray(checks) && checks.every((entry) =>
    isRecord(entry) && isText(entry.tool) && (entry.status === 'pass' || entry.status === 'skip'));
  const validRepro = reproRerun === undefined || (
    isRecord(reproRerun) && reproRerun.exitCode === 0
    && isText(reproRerun.stdoutDigest) && isText(reproRerun.stderrDigest)
  );
  return [headSha, treeSha, baseSha, policyHash, summary].every(isText)
    && validChecks
    && (testMode === undefined || isText(testMode))
    && validRepro
    && isTimestamp(ranAt);
}

function isGateFailure(value: unknown): value is GateFailure {
  if (!isRecord(value)) return false;
  const { headSha, failing, ranAt } = value;
  return isText(headSha) && Array.isArray(failing) && failing.every(isText) && isTimestamp(ranAt);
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
  const { prNumber, mode, mergeCommitSha, mergedAt } = value;
  return isCount(prNumber)
    && (mode === 'full' || mode === 'stack')
    && (mergeCommitSha === undefined || isText(mergeCommitSha))
    && isTimestamp(mergedAt);
}

function isWorkEvent(value: unknown): value is WorkEvent {
  if (!isRecord(value)) return false;
  const { at, from, to, cause, note } = value;
  return isTimestamp(at)
    && (from === 'none' || workStages.has(from))
    && workStages.has(to)
    && eventCauses.has(cause)
    && (note === undefined || typeof note === 'string');
}

function isWorkActiveRun(value: unknown): value is WorkActiveRun {
  if (!isRecord(value)) return false;
  const { kind, pid, token, startedAt } = value;
  return (kind === 'repro' || kind === 'gate')
    && isCount(pid) && pid > 0
    && isText(token)
    && isTimestamp(startedAt);
}

function isWorkItem(value: unknown): value is WorkItem {
  if (!isRecord(value)) return false;
  const {
    id, title, contract, ownerId, model, binding, pr, rebases, failedVerdicts, reproAttempts,
    activeRun, createdAt, updatedAt, history, stage, kind, repro, lastGate, lastVerdict,
    gate, verdict, landingPending, landing, stoppedFrom, stop,
  } = value;
  if (![id, title, ownerId].every(isText)
    || (contract !== undefined && typeof contract !== 'string')
    || (model !== undefined && !isText(model))
    || !isWorkBinding(binding)
    || (pr !== undefined && (!isCount(pr) || pr <= 0))
    || !isCount(rebases) || !isCount(failedVerdicts) || !isCount(reproAttempts)
    || (activeRun !== undefined && !isWorkActiveRun(activeRun))
    || !isTimestamp(createdAt) || !isTimestamp(updatedAt)
    || !Array.isArray(history) || !history.every(isWorkEvent)
    || (kind !== 'bug' && kind !== 'change')
    || !workStages.has(stage)) {
    return false;
  }
  const hasValidFramedProof = kind === 'bug'
    ? isReproProof(repro)
    : (repro === undefined || isReproProof(repro));
  switch (stage) {
    case 'framed':
      return kind === 'bug' ? repro === undefined : (repro === undefined || isReproProof(repro));
    case 'repro-verified':
      return kind === 'bug' && isReproProof(repro);
    case 'building':
      return hasValidFramedProof
        && (lastGate === undefined || isGateFailure(lastGate))
        && (lastVerdict === undefined || (
          isRecord(lastVerdict) && isText(lastVerdict.verifierId)
          && typeof lastVerdict.summary === 'string' && isTimestamp(lastVerdict.at)
        ));
    case 'gated':
      return hasValidFramedProof && isGateProof(gate);
    case 'verified':
      return hasValidFramedProof && isGateProof(gate) && isWorkVerdictRef(verdict)
        && (landingPending === undefined || (
          isRecord(landingPending)
          && (landingPending.status === 'queued' || landingPending.status === 'pending-auto-merge')
          && isTimestamp(landingPending.at)
        ));
    case 'merged':
      return hasValidFramedProof && isGateProof(gate) && isWorkVerdictRef(verdict) && isWorkLanding(landing);
    case 'stopped':
      return openWorkStages.has(stoppedFrom)
        && isRecord(stop) && stopReasons.has(stop.reason) && typeof stop.note === 'string' && isTimestamp(stop.at);
    default:
      return false;
  }
}

export function isWorkStore(value: unknown): value is WorkStore {
  if (!isRecord(value)) return false;
  const { version, updatedAt, nextSeq, items } = value;
  return version === 1
    && isTimestamp(updatedAt)
    && isCount(nextSeq) && nextSeq >= 1
    && Array.isArray(items) && items.every(isWorkItem)
    && new Set(items.map(({ id }) => id)).size === items.length;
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
  if (!isWorkStore(data)) {
    throw new Error(`Invalid work store: ${storePath}`);
  }
  return data;
}

export async function acquireWorkLockWithRetry(
  lockDir: string,
  name = 'work',
  timeoutMs = 5000,
): Promise<LockHandle> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await acquireLock(lockDir, name);
    } catch (error) {
      const held = error instanceof Error && error.message.startsWith(`Lock ${name} is held by PID `);
      if (!held || Date.now() >= deadline) throw error;
      const remaining = deadline - Date.now();
      const waitMs = Math.min(remaining, 15 + Math.floor(Math.random() * 25));
      if (waitMs > 0) await delay(waitMs);
    }
  }
}

export async function updateWorkStore<T>(
  storePath: string,
  mutate: (store: WorkStore) => { readonly store: WorkStore; readonly result: T } | Promise<{ readonly store: WorkStore; readonly result: T }>,
  options: { readonly lockTimeoutMs?: number } = {},
): Promise<T> {
  const lock = await acquireWorkLockWithRetry(dirname(storePath), 'work', options.lockTimeoutMs ?? 5000);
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
  return { id: `w${store.nextSeq}`, nextSeq: store.nextSeq + 1 };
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
    binding: item.binding,
    ...(item.pr === undefined ? {} : { pr: item.pr }),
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
  item: Extract<WorkItem, { readonly stage: 'repro-verified' | 'building' | 'gated' | 'verified' | 'merged' }>,
): { readonly kind: 'bug'; readonly repro: ReproProof } | { readonly kind: 'change'; readonly repro?: ReproProof } {
  if (item.kind === 'bug') return { kind: 'bug', repro: item.repro };
  return item.repro === undefined ? { kind: 'change' } : { kind: 'change', repro: item.repro };
}

function withoutActiveRun(item: WorkItem): WorkItem {
  if (item.activeRun === undefined) return item;
  const { activeRun: _removed, ...rest } = item;
  return rest as WorkItem;
}

export function clearStaleActiveRun(item: WorkItem, isAlive: (pid: number) => boolean = pidIsAlive): WorkItem {
  if (item.activeRun === undefined || isAlive(item.activeRun.pid)) return item;
  return withoutActiveRun(item);
}

export function claimActiveRun(
  item: WorkItem,
  kind: 'repro' | 'gate',
  pid: number,
  token: string,
  now: string,
  isAlive: (pid: number) => boolean = pidIsAlive,
): WorkItem {
  const cleaned = clearStaleActiveRun(item, isAlive);
  if (cleaned.activeRun !== undefined) {
    throw new Error(`${cleaned.id} has an active ${cleaned.activeRun.kind} run (PID ${cleaned.activeRun.pid}).`);
  }
  return { ...cleaned, activeRun: { kind, pid, token, startedAt: now }, updatedAt: now };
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
  if (!isText(id)) throw new Error('Work ID must not be empty.');
  if (!isText(input.title)) throw new Error('Work title must not be empty.');
  if (!isText(input.ownerId)) throw new Error('Work owner must not be empty.');
  if (!isWorkBinding(input.binding)) throw new Error(`Invalid work binding for ${id}.`);
  const base = {
    id: id.trim(),
    title: input.title.trim(),
    ...(input.contract === undefined ? {} : { contract: input.contract }),
    ownerId: input.ownerId.trim(),
    ...(input.model === undefined ? {} : { model: input.model.trim() }),
    binding: input.binding,
    rebases: 0,
    failedVerdicts: 0,
    reproAttempts: 0,
    createdAt: now,
    updatedAt: now,
    history: [{ at: now, from: 'none' as const, to: 'framed' as const, cause: 'add' as const }],
  };
  return input.kind === 'bug'
    ? { ...base, stage: 'framed', kind: 'bug' }
    : { ...base, stage: 'framed', kind: 'change' };
}

export function applyRepro(item: WorkItem, run: ReproRun, allowPass: boolean, now: string): WorkItem {
  if (item.stage !== 'framed') {
    throw new Error(`Cannot run repro on ${item.id} in stage ${item.stage}. Repro is only legal in stage framed.`);
  }
  if (item.kind === 'change' && !allowPass) {
    throw new Error(
      `Cannot run repro on change item ${item.id} without --allow-pass. Run svega work repro ${item.id} --allow-pass -- <command>.`,
    );
  }
  if (run.timedOut) {
    throw new Error('The command did not run (timed out). A repro must run and fail.');
  }
  if (run.signal !== undefined && run.signal !== null) {
    throw new Error(`The command did not run (signal ${run.signal}). A repro must run and fail.`);
  }
  if (run.exitCode === null || run.exitCode === 126 || run.exitCode === 127) {
    throw new Error(`The command did not run (exit ${run.exitCode ?? 127}). A repro must run and fail.`);
  }
  if (run.command.length === 0) {
    throw new Error('Repro command must not be empty.');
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
    };
    const event: WorkEvent = {
      at: now,
      from: 'framed',
      to: 'repro-verified',
      cause: 'repro',
      ...(proof.expectation === 'pass' ? { note: 'weak repro (--allow-pass)' } : {}),
    };
    return {
      ...coreFields(item),
      stage: 'repro-verified',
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
  };
  const event: WorkEvent = { at: now, from: 'framed', to: 'framed', cause: 'repro', note: 'pass' };
  return {
    ...coreFields(item),
    stage: 'framed',
    kind: 'change',
    repro: proof,
    reproAttempts: attempts,
    updatedAt: now,
    history: [...item.history, event],
  };
}

export function applyGate(item: WorkItem, outcome: GateOutcome, now: string): WorkItem {
  if (item.stage !== 'building' && item.stage !== 'gated') {
    const fix = item.stage === 'framed' && item.kind === 'bug'
      ? `Run svega work repro ${item.id} -- <failing command> first.`
      : item.stage === 'framed' || item.stage === 'repro-verified'
        ? `Commit changes on ${item.binding.branch} before running svega work gate ${item.id}.`
        : item.stage === 'verified'
          ? `Run svega work land ${item.id}.`
          : `Add a new item with svega work add.`;
    throw new Error(`Cannot run gate on ${item.id} in stage ${item.stage}. ${fix}`);
  }
  const core = coreFields(item);
  const proof = proofFields(item);
  if (outcome.passed) {
    const event: WorkEvent = { at: now, from: item.stage, to: 'gated', cause: 'gate' };
    return {
      ...core,
      ...proof,
      stage: 'gated',
      gate: outcome.proof,
      updatedAt: now,
      history: [...item.history, event],
    };
  }
  const event: WorkEvent = {
    at: now,
    from: item.stage,
    to: 'building',
    cause: 'gate',
    ...(outcome.reason === undefined ? {} : { note: outcome.reason }),
  };
  return {
    ...core,
    ...proof,
    stage: 'building',
    lastGate: outcome.failure,
    updatedAt: now,
    history: [...item.history, event],
  };
}

export function applyVerdict(item: WorkItem, verdict: WorkVerdictInput, now: string): WorkItem {
  if (item.stage !== 'gated') {
    const fix = item.stage === 'framed' && item.kind === 'bug'
      ? `Run svega work repro ${item.id} -- <failing command> first.`
      : item.stage === 'verified'
        ? `Run svega work land ${item.id}.`
        : item.stage === 'merged' || item.stage === 'stopped'
          ? `Add a new item with svega work add.`
          : `Run svega work gate ${item.id} first.`;
    throw new Error(`Cannot record verdict on ${item.id} in stage ${item.stage}. ${fix}`);
  }
  if (verdict.verifierId.trim() === item.ownerId.trim()) {
    throw new Error(`Verifier must differ from the owner (${item.ownerId}).`);
  }
  const core = coreFields(item);
  const proof = proofFields(item);
  if (verdict.decision === 'fail') {
    const failedVerdicts = item.failedVerdicts + 1;
    if (failedVerdicts >= 3) {
      const event: WorkEvent = { at: now, from: 'gated', to: 'stopped', cause: 'verdict', note: 'max-retries' };
      return {
        ...core,
        stage: 'stopped',
        kind: item.kind,
        failedVerdicts,
        stoppedFrom: 'gated',
        stop: { reason: 'max-retries', note: verdict.summary, at: now },
        updatedAt: now,
        history: [...item.history, event],
      };
    }
    const event: WorkEvent = { at: now, from: 'gated', to: 'building', cause: 'verdict', note: verdict.summary };
    return {
      ...core,
      ...proof,
      stage: 'building',
      failedVerdicts,
      lastVerdict: { verifierId: verdict.verifierId.trim(), summary: verdict.summary, at: now },
      updatedAt: now,
      history: [...item.history, event],
    };
  }
  if (verdict.headSha !== item.gate.headSha) {
    throw new Error(`The gate is stale. Run svega work gate ${item.id}.`);
  }
  const ref: WorkVerdictRef = {
    prRef: verdict.prRef,
    verifierId: verdict.verifierId.trim(),
    decision: verdict.decision,
    headSha: verdict.headSha,
    patchId: verdict.patchId,
    recordedAt: verdict.recordedAt,
  };
  const event: WorkEvent = { at: now, from: 'gated', to: 'verified', cause: 'verdict' };
  return {
    ...core,
    ...proof,
    stage: 'verified',
    gate: item.gate,
    verdict: ref,
    updatedAt: now,
    history: [...item.history, event],
  };
}

export function applyLanding(item: WorkItem, landing: WorkLanding, now: string): WorkItem {
  if (item.stage !== 'verified') {
    const fix = item.stage === 'gated'
      ? `Run svega work verdict ${item.id} first.`
      : item.stage === 'building'
        ? `Run svega work gate ${item.id}, then svega work verdict ${item.id}.`
        : item.stage === 'framed' && item.kind === 'bug'
          ? `Run svega work repro ${item.id} -- <failing command> first.`
          : item.stage === 'merged' || item.stage === 'stopped'
            ? `Add a new item with svega work add.`
            : `Commit changes and run svega work gate ${item.id}.`;
    throw new Error(`Cannot land ${item.id} in stage ${item.stage}. ${fix}`);
  }
  const core = coreFields(item);
  const proof = proofFields(item);
  const event: WorkEvent = { at: now, from: 'verified', to: 'merged', cause: 'land' };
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
  if (item.stage !== 'verified') {
    const fix = item.stage === 'gated'
      ? `Run svega work verdict ${item.id} first.`
      : `Move ${item.id} to verified before landing.`;
    throw new Error(`Cannot mark landing pending on ${item.id} in stage ${item.stage}. ${fix}`);
  }
  return {
    ...item,
    landingPending: { status, at: now },
    updatedAt: now,
  };
}

export function stopWork(item: WorkItem, reason: StopTheLineReason, note: string, now: string): WorkItem {
  if (!isOpenWorkItem(item)) {
    throw new Error(`Cannot stop ${item.id} in terminal stage ${item.stage}. Add a new item with svega work add.`);
  }
  const trimmed = note.trim();
  if ((reason === 'high-risk' || reason === 'operator-hold') && !trimmed) {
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
    ...coreFields(item),
    stage: 'stopped',
    kind: item.kind,
    stoppedFrom: item.stage,
    stop: { reason, note: trimmed, at: now },
    updatedAt: now,
    history: [...item.history, event],
  };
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
      ((current.stage === 'framed' && current.kind === 'change') || current.stage === 'repro-verified')
      && seen.branchHeadSha !== undefined
      && seen.branchHeadSha !== current.binding.baseSha
    ) {
      const event: WorkEvent = { at: now, from: current.stage, to: 'building', cause: 'observed' };
      const nextProof: { readonly kind: 'bug'; readonly repro: ReproProof } | { readonly kind: 'change'; readonly repro?: ReproProof } =
        current.stage === 'repro-verified'
          ? { kind: 'bug', repro: current.repro }
          : current.repro === undefined
            ? { kind: 'change' }
            : { kind: 'change', repro: current.repro };
      current = {
        ...coreFields(current),
        ...nextProof,
        stage: 'building',
        updatedAt: now,
        history: [...current.history, event],
      };
      changes.push(event);
      mutated = true;
      continue;
    }

    if (
      current.stage === 'gated'
      && seen.branchHeadSha !== undefined
      && seen.branchHeadSha !== current.gate.headSha
    ) {
      const event: WorkEvent = { at: now, from: 'gated', to: 'building', cause: 'observed', note: 'gate stale' };
      current = {
        ...coreFields(current),
        ...proofFields(current),
        stage: 'building',
        updatedAt: now,
        history: [...current.history, event],
      };
      changes.push(event);
      mutated = true;
      continue;
    }

    if (current.stage === 'verified') {
      if (seen.remote.available && seen.remote.pr?.state === 'merged') {
        const pr = seen.remote.pr;
        const landing: WorkLanding = {
          prNumber: pr.number,
          mode: 'full',
          ...(pr.mergeCommitSha === undefined ? {} : { mergeCommitSha: pr.mergeCommitSha }),
          mergedAt: pr.mergedAt ?? now,
        };
        const event: WorkEvent = { at: now, from: 'verified', to: 'merged', cause: 'observed' };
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
          mergedAt: now,
        };
        const event: WorkEvent = { at: now, from: 'verified', to: 'merged', cause: 'observed' };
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

      if (seen.verdictValid !== undefined) {
        if (!seen.verdictValid.valid) {
          const event: WorkEvent = {
            at: now,
            from: 'verified',
            to: 'building',
            cause: 'observed',
            note: seen.verdictValid.reason,
          };
          current = {
            ...coreFields(current),
            ...proofFields(current),
            stage: 'building',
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
    item.stage === 'framed'
    && item.kind === 'bug'
    && seen.branchHeadSha !== undefined
    && seen.branchHeadSha !== item.binding.baseSha
  ) {
    findings.push('commits before repro proof');
  }

  const hours = elapsedHours(item.updatedAt, now);
  if (
    (item.stage === 'framed' || item.stage === 'repro-verified' || item.stage === 'building')
    && hours >= 24
  ) {
    findings.push(`no commits for ${Math.floor(hours)}h`);
  }
  if (item.stage === 'gated' && hours >= 4) {
    findings.push(`waiting for verifier ${Math.floor(hours)}h`);
  }
  if (item.stage === 'verified' && item.landingPending === undefined && hours >= 4) {
    findings.push('verified, not landed');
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
    findings.push('weak repro');
  }

  return findings;
}

function formatCommandArgv(argv: readonly string[]): string {
  return argv.map((part) => (/[\s"'$`\\]/.test(part) ? JSON.stringify(part) : part)).join(' ');
}

export function verifierKickoff(
  item: Extract<WorkItem, { readonly stage: 'gated' }>,
  context: { readonly svegaRoot: string; readonly verifySurface?: string },
): string {
  const workerPath = join(context.svegaRoot, 'skills', 'svega', 'worker.md');
  const reproLine = 'repro' in item && item.repro !== undefined
    ? item.repro.expectation === 'pass'
      ? `Repro (weak, --allow-pass): \`${formatCommandArgv(item.repro.command)}\` exited ${item.repro.exitCode} on base and 0 on head.`
      : `Repro: \`${formatCommandArgv(item.repro.command)}\` exited ${item.repro.exitCode} on base and 0 on head.`
    : 'Repro: No failing repro was recorded.';
  const lines = [
    `Read ${workerPath} before anything else.`,
    `You are the independent verifier for work item ${item.id}: "${item.title}" (${item.kind}).`,
    `Worktree: ${item.binding.worktreeRoot}   Branch: ${item.binding.branch}   Head: ${item.gate.headSha}   Base: ${item.gate.baseSha}`,
    `Contract: ${item.contract ?? 'none recorded'}`,
    reproLine,
    `Gate: ${item.gate.summary}`,
    ...(context.verifySurface === undefined ? [] : [`Verify surface: ${context.verifySurface}`]),
    `Inspect \`git diff ${item.gate.baseSha}...${item.gate.headSha}\` and exercise the behavior yourself. Do not rely on the builder's account.`,
    'When done, run exactly one of:',
    `  svega work verdict ${item.id} --pass --by <your-id> --evidence "<what you ran and saw>"`,
    `  svega work verdict ${item.id} --pass-notes --by <your-id> --evidence "<...>" --summary "<notes>"`,
    `  svega work verdict ${item.id} --fail --by <your-id> --evidence "<...>" --summary "<what is wrong>"`,
  ];
  return lines.join('\n');
}

export function builderKickoff(
  item: Extract<WorkItem, { readonly stage: 'framed' | 'repro-verified' | 'building' }>,
  context: { readonly svegaRoot: string },
): string {
  const workerPath = join(context.svegaRoot, 'skills', 'svega', 'worker.md');
  const lines = [
    `Read ${workerPath} before anything else.`,
    `You are the builder for work item ${item.id}: "${item.title}" (${item.kind}).`,
    `Worktree: ${item.binding.worktreeRoot}   Branch: ${item.binding.branch}   Base: ${item.binding.baseSha}`,
    `Contract: ${item.contract ?? 'none recorded'}`,
  ];
  if (item.stage === 'framed' && item.kind === 'bug') {
    lines.push(`Reproduce the bug on base first: svega work repro ${item.id} -- <failing command>`);
  } else if (item.stage === 'repro-verified') {
    lines.push(`Repro: \`${formatCommandArgv(item.repro.command)}\` (exited ${item.repro.exitCode} on base).`);
    lines.push(`Commit the fix on ${item.binding.branch}, then run svega work gate ${item.id}.`);
  } else if (item.stage === 'building' && item.lastVerdict !== undefined) {
    lines.push(`Previous verifier (${item.lastVerdict.verifierId}) reported: ${item.lastVerdict.summary}`);
    lines.push(`Address every finding, commit on ${item.binding.branch}, then run svega work gate ${item.id}.`);
  } else {
    lines.push(`Implement the change and commit on ${item.binding.branch}, then run svega work gate ${item.id}.`);
  }
  return lines.join('\n');
}

export function nextAction(item: WorkItem, seen: WorkObservation, context: NextContext): WorkNext {
  switch (item.stage) {
    case 'framed':
      if (item.kind === 'bug') {
        return {
          id: item.id,
          stage: item.stage,
          actor: 'owner',
          action: 'reproduce the bug on base before editing',
          command: `svega work repro ${item.id} -- <failing command>`,
          kickoff: builderKickoff(item, context),
        };
      }
      return {
        id: item.id,
        stage: item.stage,
        actor: 'owner',
        action: `commit changes on ${item.binding.branch} in ${item.binding.worktreeRoot}`,
        kickoff: builderKickoff(item, context),
      };
    case 'repro-verified':
      return {
        id: item.id,
        stage: item.stage,
        actor: 'owner',
        action: `commit the fix on ${item.binding.branch} in ${item.binding.worktreeRoot}`,
        kickoff: builderKickoff(item, context),
      };
    case 'building':
      if (item.lastVerdict !== undefined) {
        return {
          id: item.id,
          stage: item.stage,
          actor: 'owner',
          action: `address verifier feedback (${item.lastVerdict.summary}), then run svega work gate ${item.id}`,
          command: `svega work gate ${item.id}`,
          kickoff: builderKickoff(item, context),
        };
      }
      if (item.lastGate !== undefined) {
        return {
          id: item.id,
          stage: item.stage,
          actor: 'owner',
          action: `fix ${item.lastGate.failing.join(', ')}, then run svega work gate ${item.id}`,
          command: `svega work gate ${item.id}`,
        };
      }
      if (seen.clean === false) {
        return {
          id: item.id,
          stage: item.stage,
          actor: 'owner',
          action: `commit uncommitted changes in ${item.binding.worktreeRoot}, then run svega work gate ${item.id}`,
          command: `svega work gate ${item.id}`,
        };
      }
      return {
        id: item.id,
        stage: item.stage,
        actor: 'owner',
        action: `run the gate on ${item.id}`,
        command: `svega work gate ${item.id}`,
      };
    case 'gated':
      return {
        id: item.id,
        stage: item.stage,
        actor: 'verifier',
        action: `independently verify ${item.id} (not ${item.ownerId})`,
        command: `svega work verdict ${item.id} --pass|--pass-notes|--fail --by <id> --evidence <ref>`,
        kickoff: verifierKickoff(item, context),
      };
    case 'verified': {
      if (item.landingPending !== undefined) {
        return {
          id: item.id,
          stage: item.stage,
          actor: 'none',
          action: `wait for merge (${item.landingPending.status})`,
          command: 'svega work status',
        };
      }
      const hasPr = item.pr !== undefined || (seen.remote.available && seen.remote.pr !== undefined);
      if (!hasPr) {
        return {
          id: item.id,
          stage: item.stage,
          actor: 'owner',
          action: `open a pull request for ${item.binding.branch}`,
          command: `gh pr create --head ${item.binding.branch}`,
        };
      }
      if (context.landingAction === 'rebase-required') {
        const trunk = context.trunkRef ?? item.binding.baseRef;
        return {
          id: item.id,
          stage: item.stage,
          actor: 'owner',
          action: `rebase onto ${trunk} in ${item.binding.worktreeRoot}, then run svega work gate ${item.id}`,
          command: `git rebase ${trunk}`,
        };
      }
      if (context.landingAction === 'hold-third-rebase') {
        return {
          id: item.id,
          stage: item.stage,
          actor: 'none',
          action: 'escalate to operator (third rebase required)',
          command: `svega work stop ${item.id} --reason operator-hold --note "third rebase"`,
        };
      }
      if (context.landingAction === 'blocked-unverified-loosening') {
        return {
          id: item.id,
          stage: item.stage,
          actor: 'none',
          action: 'countersign gate loosening before landing',
          command: `svega verdict countersign --pr ${item.verdict.prRef}`,
        };
      }
      if (context.landingAction === 'check-merge-result') {
        return {
          id: item.id,
          stage: item.stage,
          actor: 'owner',
          action: 'check merge result against trunk before landing',
          command: `svega work land ${item.id}`,
        };
      }
      return {
        id: item.id,
        stage: item.stage,
        actor: 'lander',
        action: `land ${item.id}`,
        command: `svega work land ${item.id} --merge`,
      };
    }
    case 'merged':
      return {
        id: item.id,
        stage: item.stage,
        actor: 'none',
        action: 'merged',
        command: 'svega work status',
      };
    case 'stopped':
      return {
        id: item.id,
        stage: item.stage,
        actor: 'none',
        action: `stopped (${item.stop.reason})`,
        command: 'svega work status',
      };
  }
}

export function computeWorkMetrics(items: readonly WorkItem[], _now: string): WorkMetrics {
  const byStage: Record<WorkStage, number> = {
    framed: 0,
    'repro-verified': 0,
    building: 0,
    gated: 0,
    verified: 0,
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
    if (item.stage === 'verified' || item.stage === 'merged') {
      totalVerifiedOrMerged++;
      if (item.failedVerdicts === 0) firstPassVerified++;
    }
    if (item.kind === 'bug' && item.stage !== 'framed' && item.stage !== 'stopped') {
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
      if (event.from === 'gated' && event.to === 'building' && event.cause === 'observed') {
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
  for (const { id, event } of input.changes) {
    const suffix = event.note ? ` (${event.note})` : '';
    lines.push(`${id} ${event.from} → ${event.to}${suffix}`);
  }
  const open = input.items.filter(isOpenWorkItem);
  if (open.length === 0) {
    lines.push('No open work items.');
  } else {
    const rows = open.map((item) => {
      const seen = input.observations[item.id];
      const pr = item.pr !== undefined
        ? `#${item.pr}`
        : seen?.remote.available && seen.remote.pr !== undefined
          ? `#${seen.remote.pr.number}`
          : '-';
      const ci = seen?.remote.available && seen.remote.pr !== undefined ? seen.remote.pr.ci : '-';
      const age = formatAge(item.updatedAt, input.now);
      const itemStuck = input.stuck[item.id] ?? [];
      const note = itemStuck.length > 0
        ? `stuck: ${itemStuck.join('; ')}`
        : item.stage === 'gated'
          ? 'waiting for verifier'
          : item.stage === 'verified' && item.landingPending !== undefined
            ? item.landingPending.status
            : item.title;
      return [item.id, item.stage, item.kind, item.ownerId, item.binding.branch, pr, ci, age, note] as const;
    });
    const headers = ['ID', 'STAGE', 'KIND', 'OWNER', 'BRANCH', 'PR', 'CI', 'AGE', 'NOTE'] as const;
    const widths = headers.map((header, index) => Math.max(
      header.length,
      ...rows.map((row) => (row[index] ?? '').length),
    ));
    const formatRow = (cols: readonly string[]) => cols.map((col, index) =>
      index === cols.length - 1 ? col : col.padEnd((widths[index] ?? col.length) + 2)).join('');
    lines.push(formatRow(headers));
    for (const row of rows) lines.push(formatRow(row));
  }

  lines.push('');
  const topRecurring = [...input.recurring].sort((left, right) => right.count - left.count).slice(0, 3);
  if (topRecurring.length > 0) {
    const summary = topRecurring.map(({ id, count }) => `${id} ×${count}`).join(', ');
    lines.push(`Recurring: ${summary}   (svega evolve mine)`);
  }

  const { metrics } = input;
  const metricParts = [
    `Open ${metrics.openCount}`,
    `merged ${metrics.mergedCount}`,
    `stopped ${metrics.stoppedCount}`,
  ];
  if (metrics.firstPassVerifyRate !== undefined) {
    metricParts.push(`first-pass verify ${Math.round(metrics.firstPassVerifyRate * 100)}%`);
  }
  if (metrics.totalBugsPastFramed > 0) {
    metricParts.push(`strong repro ${metrics.strongReproCount}/${metrics.totalBugsPastFramed}`);
  }
  if (metrics.medianFramedToMergedMs !== undefined) {
    metricParts.push(`median framed→merged ${formatDurationMs(metrics.medianFramedToMergedMs)}`);
  }
  lines.push(metricParts.join(' · '));

  if (input.legacyFleetOpenCount > 0) {
    const plural = input.legacyFleetOpenCount === 1 ? 'item' : 'items';
    lines.push(`${input.legacyFleetOpenCount} legacy fleet ${plural} (svega fleet audit)`);
  }
  if (!input.remote.available) {
    lines.push(`Remote: unavailable (${input.remote.reason}); showing local refs only`);
  }
  lines.push(open.length > 0 ? 'next: svega work next' : 'next: svega work add "<title>"');
  return lines.join('\n');
}

export function formatWorkNextText(actions: readonly WorkNext[]): string {
  if (actions.length === 0) {
    return 'No open work items.\nnext: svega work add "<title>"';
  }
  const blocks = actions.map((entry) => {
    const lines = [
      `${entry.id} [${entry.stage}] ${entry.actor}`,
      `  ${entry.action}`,
      ...(entry.command === undefined ? [] : [`  ${entry.command}`]),
      ...(entry.kickoff === undefined ? [] : ['', entry.kickoff]),
    ];
    return lines.join('\n');
  });
  const firstCommand = actions.find((entry) => entry.command !== undefined)?.command ?? 'svega work status';
  return `${blocks.join('\n\n')}\n\nnext: ${firstCommand}`;
}
