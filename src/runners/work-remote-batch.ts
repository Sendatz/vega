import type { WorkItem, WorkRemoteObservation, WorkRemotePr } from '../types.js';

type JsonRecord = Record<string, unknown>;

const HOLD: WorkRemoteObservation = { available: false, reason: 'remote batch data is incomplete or ambiguous' };
const ROLLUP_STATES = new Set(['EXPECTED', 'ERROR', 'FAILURE', 'PENDING', 'SUCCESS']);
const CONTEXT_STATES = new Set(['EXPECTED', 'ERROR', 'FAILURE', 'PENDING', 'SUCCESS']);
const CHECK_STATUSES = new Set(['EXPECTED', 'IN_PROGRESS', 'PENDING', 'QUEUED', 'REQUESTED', 'WAITING', 'COMPLETED']);
const CHECK_CONCLUSIONS = new Set([
  'ACTION_REQUIRED', 'CANCELLED', 'FAILURE', 'NEUTRAL', 'SKIPPED', 'STALE', 'STARTUP_FAILURE', 'SUCCESS', 'TIMED_OUT',
]);
const NON_FAILING_CONCLUSIONS = new Set(['NEUTRAL', 'SKIPPED', 'SUCCESS']);
const HEX_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOid(value: unknown): value is string {
  return typeof value === 'string' && HEX_OID.test(value);
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (parts === null) return false;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4]);
  const minute = Number(parts[5]);
  const second = Number(parts[6]);
  const zone = parts[7];
  if (zone === undefined) return false;
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const monthDays = daysInMonth[month - 1];
  if (monthDays === undefined || day < 1 || day > monthDays || hour > 23 || minute > 59 || second > 59) return false;
  if (zone !== 'Z') {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

function summarizeCi(value: unknown): WorkRemotePr['ci'] | undefined {
  if (value === null) return 'none';
  if (!isRecord(value) || typeof value.state !== 'string' || !ROLLUP_STATES.has(value.state)) return undefined;
  const contexts = value.contexts;
  if (!isRecord(contexts) || !Array.isArray(contexts.nodes) || !isRecord(contexts.pageInfo)) return undefined;
  if (contexts.pageInfo.hasNextPage !== false || contexts.nodes.length === 0 || contexts.nodes.length > 32) return undefined;

  let hasFailure = value.state === 'ERROR' || value.state === 'FAILURE';
  let hasPending = value.state === 'EXPECTED' || value.state === 'PENDING';
  for (const context of contexts.nodes) {
    if (!isRecord(context) || typeof context.__typename !== 'string') return undefined;
    if (context.__typename === 'StatusContext') {
      if (typeof context.state !== 'string' || !CONTEXT_STATES.has(context.state)) return undefined;
      hasFailure ||= context.state === 'ERROR' || context.state === 'FAILURE';
      hasPending ||= context.state === 'EXPECTED' || context.state === 'PENDING';
      continue;
    }
    if (context.__typename !== 'CheckRun' || typeof context.status !== 'string' || !CHECK_STATUSES.has(context.status)) {
      return undefined;
    }
    if (context.status === 'COMPLETED') {
      if (typeof context.conclusion !== 'string' || !CHECK_CONCLUSIONS.has(context.conclusion)) return undefined;
      if (!NON_FAILING_CONCLUSIONS.has(context.conclusion)) hasFailure = true;
    } else {
      if (context.conclusion !== null) return undefined;
      hasPending = true;
    }
  }
  if (hasFailure) return 'failing';
  if (hasPending || value.state !== 'SUCCESS') return 'pending';
  return 'passing';
}

function recordedHead(item: WorkItem): string | undefined {
  if (item.stage === 'review-passed') return item.verdict.headSha;
  if (item.stage === 'checks-passed') return item.gate.headSha;
  if (item.stage === 'merged') return item.verdict.headSha === item.gate.headSha ? item.gate.headSha : undefined;
  return undefined;
}

function parsePullRequest(
  value: unknown,
  repository: string,
  item: WorkItem,
  allowDifferentNumber = false,
  requireRecordedHead = true,
): WorkRemotePr | undefined {
  if (!isRecord(value)) return undefined;
  const { number, state, headRefOid, headRefName, mergedAt, mergeCommit, isCrossRepository, baseRepository, commits } = value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) return undefined;
  if (!allowDifferentNumber && item.pr !== undefined && number !== item.pr) return undefined;
  if (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED') return undefined;
  if (!isOid(headRefOid) || headRefName !== item.binding.branch || isCrossRepository !== false) return undefined;
  if (!isRecord(baseRepository) || baseRepository.nameWithOwner !== repository) return undefined;
  if (state !== 'MERGED' && mergedAt !== null) return undefined;

  const mergeCommitSha = isRecord(mergeCommit) && isOid(mergeCommit.oid) ? mergeCommit.oid : undefined;
  const hasMergeCommit = mergeCommitSha !== undefined;
  if (state === 'MERGED') {
    if (!hasMergeCommit || !isTimestamp(mergedAt) || (requireRecordedHead && recordedHead(item) !== headRefOid)) return undefined;
  } else if (mergeCommit !== null && (!hasMergeCommit || state !== 'OPEN')) {
    return undefined;
  }

  if (!isRecord(commits) || !Array.isArray(commits.nodes) || commits.nodes.length !== 1) return undefined;
  const commitNode = commits.nodes[0];
  if (!isRecord(commitNode) || !isRecord(commitNode.commit) || commitNode.commit.oid !== headRefOid) return undefined;
  const ci = summarizeCi(commitNode.commit.statusCheckRollup);
  if (ci === undefined) return undefined;

  return {
    number,
    state: state === 'OPEN' ? 'open' : state === 'CLOSED' ? 'closed' : 'merged',
    headSha: headRefOid,
    ci,
    ...(state === 'MERGED' && mergeCommitSha !== undefined ? { mergeCommitSha } : {}),
    ...(state === 'MERGED' && typeof mergedAt === 'string' ? { mergedAt } : {}),
  };
}

export function discoveredPrIndexes(value: unknown, items: readonly WorkItem[]): ReadonlyMap<number, ReadonlySet<number>> {
  const discoveries = new Map<number, Set<number>>();
  if (isRecord(value) && isRecord(value.data) && isRecord(value.data.repository)) {
    const remoteRepository = value.data.repository;
    for (const [index] of items.entries()) {
      const group = remoteRepository[`q${index}`];
      if (!isRecord(group) || !Array.isArray(group.nodes)) continue;
      for (const node of group.nodes) {
        if (!isRecord(node) || typeof node.number !== 'number' || !Number.isSafeInteger(node.number) || node.number <= 0) continue;
        const indexes = discoveries.get(node.number) ?? new Set<number>();
        indexes.add(index);
        discoveries.set(node.number, indexes);
      }
    }
  }
  return discoveries;
}

export function parseRemoteBatch(
  value: unknown,
  repository: string,
  items: readonly WorkItem[],
): readonly WorkRemoteObservation[] {
  const conflicts = new Set<number>();
  const reservations = new Map<number, Set<number>>();
  for (const [index, item] of items.entries()) {
    if (item.pr === undefined) continue;
    const indexes = reservations.get(item.pr) ?? new Set<number>();
    indexes.add(index);
    reservations.set(item.pr, indexes);
    if (indexes.size > 1) for (const reservedIndex of indexes) conflicts.add(reservedIndex);
  }

  const discoveries = discoveredPrIndexes(value, items);
  for (const [number, indexes] of discoveries) {
    if (indexes.size > 1) for (const index of indexes) conflicts.add(index);
    const reservedIndexes = reservations.get(number);
    if (reservedIndexes === undefined) continue;
    for (const index of indexes) {
      for (const reservedIndex of reservedIndexes) {
        if (index !== reservedIndex) {
          conflicts.add(index);
          conflicts.add(reservedIndex);
        }
      }
    }
  }

  if (!isRecord(value) || ('errors' in value && (!Array.isArray(value.errors) || value.errors.length > 0))) {
    return items.map(() => HOLD);
  }
  const data = value.data;
  if (!isRecord(data) || !isRecord(data.repository) || data.repository.nameWithOwner !== repository) {
    return items.map(() => HOLD);
  }
  const remoteRepository = data.repository;

  return items.map((item, index) => {
    if (conflicts.has(index)) return HOLD;
    const group = remoteRepository[`q${index}`];
    if (!isRecord(group) || !Array.isArray(group.nodes) || !isRecord(group.pageInfo) || group.pageInfo.hasNextPage !== false) {
      return HOLD;
    }
    if (group.nodes.length === 0) return item.pr === undefined ? { available: true } : HOLD;
    if (item.pr !== undefined && group.nodes.length === 2) {
      const candidates = group.nodes.map((node) => parsePullRequest(node, repository, item, true, false));
      if (candidates.some((candidate) => candidate === undefined)) return HOLD;
      const rows = candidates.filter((candidate): candidate is WorkRemotePr => candidate !== undefined);
      if (rows[0]?.number === rows[1]?.number) return HOLD;
      const matches = rows.filter((candidate) => candidate.number === item.pr);
      if (matches.length !== 1) return HOLD;
      const matchedNode = group.nodes.find((node) => isRecord(node) && node.number === item.pr);
      const pr = parsePullRequest(matchedNode, repository, item);
      return pr === undefined ? HOLD : { available: true, pr };
    }
    if (group.nodes.length !== 1) return HOLD;
    const pr = parsePullRequest(group.nodes[0], repository, item);
    return pr === undefined ? HOLD : { available: true, pr };
  });
}
