import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  CachePaths, ExecutionCostMetrics, FleetItem, FleetMetrics, FleetStage, FleetStopReason, ModelYieldMetrics, VerdictRecord,
} from '../types.js';
import { readJsonIfExists, writeJsonAtomic } from './cache.js';
import { acquireLock, releaseLock } from './lock.js';
import { requireTaskModelId } from './task-model.js';
import { verdictMissionJobKey } from './verdict-ledger.js';

export interface FleetStore {
  readonly version: 1;
  readonly repoRoot: string;
  readonly updatedAt: string;
  readonly lastTickHash?: string;
  readonly items: readonly FleetItem[];
}

export type FleetStageUpdate = Readonly<Pick<FleetItem, 'stage' | 'stopReason' | 'reproEvidence'
  | 'lastPushedSha' | 'lastTrailAt' | 'prNumber' | 'estimatedCostUsd' | 'durationMs' | 'mergedAt' | 'reverted'>
  & Partial<Pick<FleetItem, 'attempts' | 'rebasedCount' | 'ownerId' | 'ownerModel'>>
  & { nonBugWork?: boolean; runId?: string }>;

const fleetStages: ReadonlySet<unknown> = new Set<FleetStage>([
  'triage', 'repro', 'build', 'verify', 'land', 'merged', 'stopped', 'failed',
]);
const stopReasons: ReadonlySet<unknown> = new Set<FleetStopReason>([
  'cannot-reproduce', 'expected-behavior', 'high-risk', 'user-requested-stop', 'retry-limit-reached',
  'not-reproduced', 'operator-hold', 'max-retries',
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

function isExecutionCost(value: unknown): value is ExecutionCostMetrics {
  if (!isRecord(value)) return false;
  const {
    durationMs, attempts, model, estimatedCostUsd, inputTokens, outputTokens, runId, missionJobKey, role, decision, recordedAt, previousRevisionIndex,
  } = value;
  return isNonnegative(durationMs) && isCount(attempts)
    && [model, runId, missionJobKey].every((text) => text === undefined || isText(text))
    && (estimatedCostUsd === undefined || isNonnegative(estimatedCostUsd))
    && [inputTokens, outputTokens].every((count) => count === undefined || isCount(count))
    && (role === undefined || role === 'owner' || role === 'verifier')
    && (decision === undefined || decision === 'pass' || decision === 'pass-notes' || decision === 'fail')
    && (recordedAt === undefined || isTimestamp(recordedAt))
    && (previousRevisionIndex === undefined || isCount(previousRevisionIndex));
}

function isFleetItem(value: unknown): value is FleetItem {
  if (!isRecord(value)) return false;
  const {
    id, title, branch, prNumber, ownerId, ownerModel, stage, stopReason, reproEvidence, lastPushedSha,
    lastPushedAt, lastTrailAt, firstObservedAt, startedAt, stuckAfterMs, attempts, rebasedCount,
    estimatedCostUsd, durationMs, costHistory, mergedAt, reverted,
  } = value;
  return [id, title, branch, ownerId].every(isText) && fleetStages.has(stage)
    && (stopReason === undefined ? stage !== 'stopped' : stopReasons.has(stopReason))
    && (prNumber === undefined || (isCount(prNumber) && prNumber > 0))
    && [ownerModel, reproEvidence, lastPushedSha].every((text) => text === undefined || isText(text))
    && [lastPushedAt, lastTrailAt, firstObservedAt, mergedAt].every((stamp) => stamp === undefined || isTimestamp(stamp))
    && (stage !== 'merged' || (prNumber !== undefined && mergedAt !== undefined))
    && isTimestamp(startedAt) && isNonnegative(stuckAfterMs) && isCount(attempts) && isCount(rebasedCount)
    && [estimatedCostUsd, durationMs].every((amount) => amount === undefined || isNonnegative(amount))
    && (costHistory === undefined || (Array.isArray(costHistory) && costHistory.every(isExecutionCost)))
    && (reverted === undefined || typeof reverted === 'boolean');
}

function isFleetStore(value: unknown): value is FleetStore {
  if (!isRecord(value)) return false;
  const { version, repoRoot, updatedAt, lastTickHash, items } = value;
  return version === 1 && isText(repoRoot) && isTimestamp(updatedAt)
    && (lastTickHash === undefined || isText(lastTickHash))
    && Array.isArray(items) && items.every(isFleetItem)
    && new Set(items.map(({ id }) => id)).size === items.length;
}

export function defaultFleetStorePath({ evidenceDir }: Pick<CachePaths, 'evidenceDir'>): string {
  return join(evidenceDir, 'fleet.json');
}

export async function loadFleetStore(storePath: string, repoRoot: string): Promise<FleetStore> {
  const store = await readJsonIfExists(storePath);
  if (store === undefined) return { version: 1, repoRoot, updatedAt: new Date().toISOString(), items: [] };
  if (!isFleetStore(store)) throw new Error(`Invalid fleet store at ${storePath}`);
  if (store.repoRoot !== repoRoot) throw new Error(`Fleet store belongs to a different repository: ${store.repoRoot}`);
  return store;
}

export async function saveFleetStore(storePath: string, store: FleetStore): Promise<void> {
  if (!isFleetStore(store)) throw new Error(`Invalid fleet store at ${storePath}`);
  const lock = await acquireLock(dirname(storePath), basename(storePath));
  try {
    await writeJsonAtomic(storePath, store);
  } finally {
    await releaseLock(lock);
  }
}

function writeFleetItem(store: FleetStore, item: FleetItem): FleetStore {
  const { id } = item;
  if (!isFleetItem(item)) throw new Error(`Invalid fleet item: ${id}`);
  const existing = store.items.find((previous) => previous.id === id);
  if (isDeepStrictEqual(existing, item)) return store;
  const items = existing === undefined
    ? [...store.items, item]
    : store.items.map((previous) => previous.id === id ? item : previous);
  return { ...store, updatedAt: new Date().toISOString(), items };
}

export function upsertFleetItem(store: FleetStore, item: FleetItem): FleetStore {
  const existing = store.items.find((previous) => previous.id === item.id);
  const assigned = existing?.ownerId !== item.ownerId || existing.ownerModel !== item.ownerModel;
  if (assigned && item.ownerModel !== undefined) requireTaskModelId(item.ownerModel);
  return writeFleetItem(store, item);
}

function nextOwnerRunId(item: FleetItem, history: readonly ExecutionCostMetrics[], explicitRunId?: string): string {
  if (explicitRunId !== undefined) return explicitRunId;
  const base = `owner-attempt-${item.attempts}-${item.ownerId}-${item.ownerModel ?? 'default'}`;
  const existing = new Set(history.map(({ runId }) => runId).filter((id): id is string => id !== undefined));
  if (!existing.has(base)) return base;
  let suffix = 2;
  while (existing.has(`${base}-r${suffix}`)) suffix++;
  return `${base}-r${suffix}`;
}

function ownerCost(
  item: FleetItem, recordedAt: string, runId = `owner-attempt-${item.attempts}-${item.ownerId}-${item.ownerModel ?? 'default'}`,
): ExecutionCostMetrics {
  return {
    role: 'owner', runId, recordedAt, durationMs: item.durationMs ?? 0, attempts: item.attempts,
    ...(item.ownerModel === undefined ? {} : { model: item.ownerModel }),
    ...(item.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: item.estimatedCostUsd }),
  };
}

function updateOwnerCost(current: FleetItem, next: FleetItem, update: FleetStageUpdate, recordedAt: string): FleetItem {
  const replaced = current.ownerId !== next.ownerId || current.ownerModel !== next.ownerModel;
  const newAttempt = replaced || current.attempts !== next.attempts;
  const history = current.costHistory ?? [];
  if (!newAttempt) {
    const previous = history.at(-1);
    const previousRunId = previous?.runId;
    const runId = update.runId ?? previousRunId;
    if (runId === previousRunId && current.estimatedCostUsd === next.estimatedCostUsd && current.durationMs === next.durationMs) {
      return next;
    }
    const revision = {
      ...ownerCost(next, recordedAt, runId),
      ...(previous !== undefined && previousRunId === undefined ? { previousRevisionIndex: history.length - 1 } : {}),
    };
    return { ...next, costHistory: [...history, revision] };
  }

  const { estimatedCostUsd: _estimatedCostUsd, durationMs: _durationMs, ...fields } = next;
  const started = {
    ...fields,
    ...(update.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: update.estimatedCostUsd }),
    ...(update.durationMs === undefined ? {} : { durationMs: update.durationMs }),
  };
  const prior = history.length === 0 && (current.estimatedCostUsd !== undefined || current.durationMs !== undefined
    || (replaced && current.ownerModel !== undefined))
    ? [ownerCost(current, recordedAt)] : history;
  if (!replaced && prior.length === 0 && started.estimatedCostUsd === undefined && started.durationMs === undefined) return started;
  const runId = nextOwnerRunId(started, prior, update.runId);
  return { ...started, costHistory: [...prior, ownerCost(started, recordedAt, runId)] };
}

function applyPushUpdate(item: FleetItem, pushedSha: string | undefined, nowIso: string): FleetItem {
  return pushedSha !== undefined && pushedSha !== item.lastPushedSha
    ? { ...item, lastPushedSha: pushedSha, lastPushedAt: nowIso }
    : item;
}

export function transitionFleetStage(
  store: FleetStore, id: string, update: FleetStageUpdate, nowIso = new Date().toISOString(),
): FleetStore {
  const item = store.items.find((candidate) => candidate.id === id);
  if (item === undefined) throw new Error(`Unknown fleet item: ${id}`);
  if (update.ownerModel !== undefined) requireTaskModelId(update.ownerModel);
  const { stopReason: previousStopReason, ...current } = item;
  const { stopReason, nonBugWork, lastPushedSha, runId: _runId, ...changes } = update;
  let next = applyPushUpdate({ ...current, ...changes }, lastPushedSha, nowIso);
  if (next.ownerId !== item.ownerId && update.ownerModel === undefined) {
    const { ownerModel: _previousOwnerModel, ...unknownModel } = next;
    next = unknownModel;
  }
  if (next.stage === 'merged') {
    if (current.stage !== 'verify' && current.stage !== 'land' && current.stage !== 'merged') {
      throw new Error(`Fleet item ${id} cannot merge from ${current.stage}`);
    }
    if (!isCount(next.prNumber) || next.prNumber === 0) {
      throw new Error(`Fleet item ${id} requires a positive PR number to merge`);
    }
    next = { ...next, mergedAt: next.mergedAt ?? nowIso };
  }
  if (current.stage === 'repro' && next.stage === 'build' && !isText(next.reproEvidence) && nonBugWork !== true) {
    throw new Error(`Fleet item ${id} requires repro evidence or nonBugWork to start building`);
  }
  if (next.stage !== 'stopped') return writeFleetItem(store, updateOwnerCost(item, next, update, nowIso));
  const reason = stopReason ?? (current.stage === 'stopped' ? previousStopReason : undefined);
  if (reason === undefined || !stopReasons.has(reason)) {
    throw new Error(`Fleet item ${id} requires a stop reason`);
  }
  return writeFleetItem(store, updateOwnerCost(item, { ...next, stopReason: reason }, update, nowIso));
}

export interface SideEffectObservation {
  readonly pushedSha?: string;
  readonly trailAt?: string;
  readonly ciState?: 'pending' | 'pass' | 'fail';
  readonly waitingOnHuman?: boolean;
  readonly error?: string;
}

export interface FleetItemAudit {
  readonly id: string;
  readonly stage: FleetStage;
  readonly health: 'healthy' | 'waiting' | 'stuck' | 'terminal';
  readonly reason: string;
  readonly shouldReplace: boolean;
}

export interface FleetAuditReport {
  readonly auditedAt: string;
  readonly changedSinceLastTick: boolean;
  readonly stateHash: string;
  readonly items: readonly FleetItemAudit[];
  readonly replaceIds: readonly string[];
  readonly waitingIds: readonly string[];
}

function timestampMs(timestamp: string | undefined): number {
  return isTimestamp(timestamp) ? Date.parse(timestamp) : -Infinity;
}

function observationFor(observations: Readonly<Record<string, SideEffectObservation>>, id: string): SideEffectObservation {
  return Object.hasOwn(observations, id) ? observations[id] ?? {} : {};
}

export function applyFleetObservations(
  store: FleetStore, observations: Readonly<Record<string, SideEffectObservation>>, nowMs: number, stateHash: string,
): FleetStore {
  const now = new Date(nowMs).toISOString();
  const items = store.items.map((item) => {
    const { pushedSha, trailAt } = observationFor(observations, item.id);
    return {
      ...applyPushUpdate(item, isText(pushedSha) ? pushedSha : undefined, now),
      firstObservedAt: item.firstObservedAt ?? now,
      ...(isTimestamp(trailAt) && timestampMs(trailAt) > timestampMs(item.lastTrailAt) ? { lastTrailAt: trailAt } : {}),
    };
  });
  if (store.lastTickHash === stateHash && isDeepStrictEqual(store.items, items)) return store;
  return { ...store, updatedAt: now, lastTickHash: stateHash, items };
}

function auditItem({ item, observed, pushedSha, trailMs, nowMs }: {
  readonly item: FleetItem;
  readonly observed: SideEffectObservation;
  readonly pushedSha: string | undefined;
  readonly trailMs: number;
  readonly nowMs: number;
}): Pick<FleetItemAudit, 'health' | 'reason'> {
  const { stage } = item;
  if (stage === 'merged' || stage === 'stopped' || stage === 'failed') {
    return { health: 'terminal', reason: item.stopReason ?? stage };
  }
  if (observed.waitingOnHuman === true) {
    return { health: 'waiting', reason: 'Waiting for an operator decision' };
  }
  if (observed.error !== undefined) return { health: 'stuck', reason: observed.error || 'Worker observation failed' };
  if (pushedSha !== undefined && pushedSha !== item.lastPushedSha) {
    return { health: 'healthy', reason: 'New pushed commit' };
  }
  if (item.firstObservedAt === undefined && pushedSha === undefined && trailMs === -Infinity) {
    return { health: 'healthy', reason: 'First audit recorded; monitoring activity' };
  }
  const lastActivityMs = Math.max(
    timestampMs(item.startedAt), timestampMs(item.firstObservedAt), timestampMs(item.lastPushedAt), trailMs,
  );
  if (nowMs - lastActivityMs > item.stuckAfterMs) {
    return { health: 'stuck', reason: 'No push or trail update within the activity window' };
  }
  return {
    health: 'healthy',
    reason: observed.ciState === undefined ? 'Within the activity window' : `CI ${observed.ciState}`,
  };
}

export function auditFleetLiveness({ store, nowMs, observations }: {
  readonly store: FleetStore;
  readonly nowMs: number;
  readonly observations: Readonly<Record<string, SideEffectObservation>>;
}): FleetAuditReport {
  const states = store.items.map((item) => {
    const observed = observationFor(observations, item.id);
    const pushedSha = isText(observed.pushedSha) ? observed.pushedSha : item.lastPushedSha;
    const trailMs = Math.max(timestampMs(item.lastTrailAt), timestampMs(observed.trailAt));
    const { health, reason } = auditItem({ item, observed, pushedSha, trailMs, nowMs });
    const audit: FleetItemAudit = { id: item.id, stage: item.stage, health, reason, shouldReplace: health === 'stuck' };
    return {
      audit,
      fingerprint: JSON.stringify([item.id, item.stage, item.stopReason, pushedSha, trailMs, observed.ciState, health]),
    };
  });
  const items = states.map(({ audit }) => audit);
  const fingerprints = states.map(({ fingerprint }) => fingerprint).sort();
  const stateHash = createHash('sha256').update(JSON.stringify(fingerprints)).digest('hex');
  return {
    auditedAt: new Date(nowMs).toISOString(),
    changedSinceLastTick: store.lastTickHash !== stateHash,
    stateHash,
    items,
    replaceIds: items.filter(({ shouldReplace }) => shouldReplace).map(({ id }) => id),
    waitingIds: items.filter(({ health }) => health === 'waiting').map(({ id }) => id),
  };
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

function recordModelRun(models: Map<string, ModelYieldMetrics>, run: {
  readonly model: string | undefined;
  readonly passed: boolean;
  readonly firstPass: boolean;
  readonly cost: number | undefined;
}): void {
  if (run.model === undefined) return;
  const previous = models.get(run.model);
  const runs = (previous?.runs ?? 0) + 1;
  const firstPassCount = (previous?.firstPassCount ?? 0) + Number(run.firstPass);
  models.set(run.model, {
    runs,
    passes: (previous?.passes ?? 0) + Number(run.passed),
    firstPassCount,
    firstPassRate: firstPassCount / runs,
    totalCostUsd: (previous?.totalCostUsd ?? 0) + (run.cost ?? 0),
    hasMeasuredCost: previous?.hasMeasuredCost === true || run.cost !== undefined,
  });
}

function distinctVerdicts(verdicts: readonly VerdictRecord[]): VerdictRecord[] {
  const seen = new Set<string>();
  return verdicts.filter(({ prRef, patchId, verifierId, recordedAt }) => {
    const key = JSON.stringify([prRef, patchId, verifierId, recordedAt]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function distinctVerificationRuns(verdicts: readonly VerdictRecord[]) {
  const runs = new Map<string, { run: ExecutionCostMetrics; decision: VerdictRecord['decision']; recordedAt: number }[]>();
  for (const verdict of verdicts) {
    const { attemptsHistory = [], metrics } = verdict;
    const attempts = metrics !== undefined && (attemptsHistory.length === 0 || verdictMissionJobKey(verdict, metrics) !== undefined)
      ? [...attemptsHistory, metrics] : attemptsHistory;
    for (const run of attempts) {
      const missionJobKey = verdictMissionJobKey(verdict, run);
      const runId = run.runId ?? (run === metrics ? verdict.runId : undefined);
      const timestamp = run.recordedAt ?? verdict.recordedAt;
      const prRunKey = runId === undefined ? [verdict.prRef, timestamp, run.model] : [verdict.prRef, runId];
      const key = JSON.stringify(missionJobKey === undefined ? prRunKey : [missionJobKey]);
      const version = { run, decision: run.decision ?? verdict.decision, recordedAt: Date.parse(timestamp) };
      const versions = runs.get(key);
      if (versions === undefined) runs.set(key, [version]);
      else if (missionJobKey !== undefined) versions.push(version);
    }
  }
  return [...runs.values()].map((versions) => {
    versions.sort((left, right) => {
      const leftMeasured = left.run.estimatedCostUsd !== undefined;
      const rightMeasured = right.run.estimatedCostUsd !== undefined;
      return Number(leftMeasured) - Number(rightMeasured) || left.recordedAt - right.recordedAt;
    });
    return versions.reduce((fallback, preferred) => ({ ...preferred, run: { ...fallback.run, ...preferred.run } }));
  });
}

export function computeFleetMetrics(items: readonly FleetItem[], verdicts: readonly VerdictRecord[] = []): FleetMetrics {
  const models = new Map<string, ModelYieldMetrics>();
  let mergedCount = 0;
  let revertedCount = 0;
  let firstPassCount = 0;
  let totalEstimatedCostUsd = 0;
  let measuredCostItems = 0;
  let measuredVerdictCount = 0;
  let totalDurationMs = 0;
  let measuredDurationItems = 0;

  for (const item of items) {
    const merged = item.stage === 'merged';
    const passed = merged || item.stage === 'land';
    const firstPass = passed && item.attempts === 1;
    mergedCount += Number(merged);
    revertedCount += Number(merged && item.reverted === true);
    firstPassCount += Number(firstPass);
    if (item.durationMs !== undefined) {
      totalDurationMs += item.durationMs;
      measuredDurationItems++;
    }
    if (item.costHistory?.length) {
      let measuredCost = false;
      const latestRuns = new Map<string | number, { index: number; run: ExecutionCostMetrics }>();
      for (const [index, run] of item.costHistory.entries()) {
        if ('previousRevisionIndex' in run && isCount(run.previousRevisionIndex)) latestRuns.delete(run.previousRevisionIndex);
        latestRuns.set(run.runId ?? index, { index, run });
      }
      for (const { index, run } of latestRuns.values()) {
        const cost = run.estimatedCostUsd;
        measuredCost ||= cost !== undefined;
        const runPassed = run.decision === undefined ? passed && index === item.costHistory.length - 1 : run.decision !== 'fail';
        totalEstimatedCostUsd += cost ?? 0;
        recordModelRun(models, { model: run.model, passed: runPassed, firstPass: runPassed && run.attempts === 1, cost });
      }
      measuredCostItems += Number(measuredCost);
    } else {
      const cost = item.estimatedCostUsd;
      measuredCostItems += Number(cost !== undefined);
      totalEstimatedCostUsd += cost ?? 0;
      recordModelRun(models, { model: item.ownerModel, passed, firstPass, cost });
    }
  }

  for (const { run, decision } of distinctVerificationRuns(verdicts)) {
    const cost = run.estimatedCostUsd;
    measuredVerdictCount += Number(cost !== undefined);
    const passed = decision !== 'fail';
    totalEstimatedCostUsd += cost ?? 0;
    recordModelRun(models, { model: run.model, passed, firstPass: passed && run.attempts === 1, cost });
  }

  return {
    totalItems: items.length,
    mergedCount,
    revertedCount,
    revertRate: ratio(revertedCount, mergedCount),
    firstPassCount,
    firstPassYield: ratio(firstPassCount, items.length),
    totalEstimatedCostUsd,
    measuredCostItems,
    measuredVerdictCount,
    avgCostPerMergedUsd: ratio(totalEstimatedCostUsd, mergedCount),
    avgDurationMs: ratio(totalDurationMs, measuredDurationItems),
    measuredDurationItems,
    byModel: Object.fromEntries(models),
  };
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function dollars(value: number): string {
  return `$${value.toFixed(2)}`;
}

function markdownText(value: string): string {
  return value.replace(/\s+/g, ' ').trim().replace(/[\\`*_\[\]{}()#+.!|<>&~]/g, '\\$&');
}

function itemLabel(id: string, item: FleetItem | undefined): string {
  if (item === undefined) return markdownText(id);
  const label = item.title === id ? id : `${id} (${item.title})`;
  return markdownText(label) + (item.prNumber === undefined ? '' : ` (PR #${item.prNumber})`);
}

function briefSection(title: string, rows: readonly string[]): string[] {
  return [`## ${title}`, '', ...(rows.length === 0 ? ['None.'] : rows), ''];
}

export function formatParallelTasksSummaryMarkdown({ store, audit, metrics, verdicts = [] }: {
  readonly store: FleetStore;
  readonly audit: FleetAuditReport;
  readonly metrics: FleetMetrics;
  readonly verdicts?: readonly VerdictRecord[];
}): string {
  const {
    totalItems, mergedCount, revertedCount, revertRate, firstPassCount, firstPassYield,
    avgCostPerMergedUsd, totalEstimatedCostUsd, measuredCostItems, measuredVerdictCount,
    avgDurationMs, measuredDurationItems, byModel,
  } = metrics;
  const items = new Map(store.items.map((item) => [item.id, item]));
  const findings = new Map(audit.items.map((item) => [item.id, item]));
  const findingRow = (id: string) => {
    const finding = findings.get(id);
    const detail = finding === undefined ? '' : ` · ${finding.stage} · ${markdownText(finding.reason)}`;
    return `- ${itemLabel(id, items.get(id))}${detail}`;
  };
  const parked = store.items.filter(({ stage }) => stage === 'stopped').map((item) => (
    `- ${itemLabel(item.id, item)} · ${item.stopReason ?? 'Stop reason missing'}`
  ));
  const modelRows = Object.entries(byModel).sort(([left], [right]) => left.localeCompare(right, 'en'))
    .map(([model, { runs, passes, firstPassCount: firstPasses, firstPassRate, totalCostUsd, hasMeasuredCost }]) => {
      const cost = hasMeasuredCost === false ? 'unmeasured' : dollars(totalCostUsd);
      return `| ${markdownText(model)} | ${runs} | ${passes} | ${firstPasses} | ${percent(firstPassRate)} | ${cost} |`;
    });
  const recorded = distinctVerdicts(verdicts);
  const failed = recorded.filter(({ decision }) => decision === 'fail').length;
  const costPerMerge = mergedCount === 0 ? 'Cost per merged PR unavailable (0 merged)' : `${dollars(avgCostPerMergedUsd)} per merged PR`;
  const partialCost = measuredCostItems !== undefined && measuredCostItems < totalItems
    ? ` (partial: ${measuredCostItems} of ${totalItems} items measured)` : '';
  const costSummary = measuredCostItems === 0 && measuredVerdictCount === 0
    ? `Cost unmeasured (0 of ${totalItems} items recorded)`
    : `${costPerMerge} · ${dollars(totalEstimatedCostUsd)} total estimated cost${partialCost}`;
  const duration = measuredDurationItems === 0 ? 'duration unmeasured' : `${avgDurationMs.toFixed(0)} ms average duration`;
  return [
    '# Fleet brief',
    '',
    `- ${mergedCount} merged of ${totalItems} items · Revert rate ${percent(revertRate)} (${revertedCount} of ${mergedCount} merged)`,
    `- First-pass yield ${percent(firstPassYield)} (${firstPassCount} of ${totalItems} items)`,
    `- ${costSummary} · ${duration}`,
    ...(recorded.length === 0 ? [] : [`- Live verification verdicts ${recorded.length - failed} passed, ${failed} failed`]),
    '',
    ...briefSection('Replace stalled workers', audit.replaceIds.map(findingRow)),
    ...briefSection('Waiting for an operator decision', audit.waitingIds.map(findingRow)),
    ...briefSection('Parked by stop-the-line', parked),
    ...briefSection('Model yield', modelRows.length === 0 ? [] : [
      '| Model | Runs | Passes | First passes | First-pass rate | Estimated cost |',
      '| --- | ---: | ---: | ---: | ---: | ---: |',
      ...modelRows,
    ]),
  ].join('\n');
}
