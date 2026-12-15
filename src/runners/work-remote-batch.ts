import type { WorkItem, WorkRemoteObservation, WorkRemotePr } from '../types.js';

type JsonRecord = Record<string, unknown>;

const HOLD: WorkRemoteObservation = { available: false, reason: 'remote batch data is incomplete or ambiguous' };
const ROLLUP_STATES = new Set(['EXPECTED', 'ERROR', 'FAILURE', 'PENDING', 'SUCCESS']);
const CONTEXT_STATES = new Set(['EXPECTED', 'ERROR', 'FAILURE', 'PENDING', 'SUCCESS']);
const CHECK_STATUSES = new Set(['QUEUED', 'IN_PROGRESS', 'COMPLETED']);
const CHECK_CONCLUSIONS = new Set([
  'ACTION_REQUIRED', 'CANCELLED', 'FAILURE', 'NEUTRAL', 'SKIPPED', 'STALE', 'STARTUP_FAILURE', 'SUCCESS', 'TIMED_OUT',
]);
const HEX_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOid(value: unknown): value is string {
  return typeof value === 'string' && HEX_OID.test(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function summarizeCi(value: unknown): WorkRemotePr['ci'] | undefined {
  if (value === null) return 'none';
  if (!isRecord(value) || typeof value.state !== 'string' || !ROLLUP_STATES.has(value.state)) return undefined;
  const contexts = value.contexts;
  if (!isRecord(contexts) || !Array.isArray(contexts.nodes) || !isRecord(contexts.pageInfo)) return undefined;
  if (contexts.pageInfo.hasNextPage !== false || contexts.nodes.length === 0) return undefined;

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
      if (context.conclusion !== 'SUCCESS') hasFailure = true;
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

function parsePullRequest(value: unknown, repository: string, item: WorkItem): WorkRemotePr | undefined {
  if (!isRecord(value)) return undefined;
  const { number, state, headRefOid, headRefName, mergedAt, mergeCommit, isCrossRepository, baseRepository, commits } = value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) return undefined;
  if (item.pr !== undefined && number !== item.pr) return undefined;
  if (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED') return undefined;
  if (!isOid(headRefOid) || headRefName !== item.binding.branch || isCrossRepository !== false) return undefined;
  if (!isRecord(baseRepository) || baseRepository.nameWithOwner !== repository) return undefined;
  if (state !== 'MERGED' && mergedAt !== null) return undefined;

  const mergeCommitSha = isRecord(mergeCommit) && isOid(mergeCommit.oid) ? mergeCommit.oid : undefined;
  const hasMergeCommit = mergeCommitSha !== undefined;
  if (state === 'MERGED') {
    if (!hasMergeCommit || !isTimestamp(mergedAt) || recordedHead(item) !== headRefOid) return undefined;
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

export function parseRemoteBatch(
  value: unknown,
  repository: string,
  items: readonly WorkItem[],
): readonly WorkRemoteObservation[] {
  const duplicateNumbers = new Set<number>();
  const seenNumbers = new Set<number>();
  for (const item of items) {
    if (item.pr === undefined) continue;
    if (seenNumbers.has(item.pr)) duplicateNumbers.add(item.pr);
    seenNumbers.add(item.pr);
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
    if (item.pr !== undefined && duplicateNumbers.has(item.pr)) return HOLD;
    const group = remoteRepository[`q${index}`];
    if (!isRecord(group) || !Array.isArray(group.nodes) || !isRecord(group.pageInfo) || group.pageInfo.hasNextPage !== false) {
      return HOLD;
    }
    if (group.nodes.length === 0) return item.pr === undefined ? { available: true } : HOLD;
    if (group.nodes.length !== 1) return HOLD;
    const pr = parsePullRequest(group.nodes[0], repository, item);
    return pr === undefined ? HOLD : { available: true, pr };
  });
}
