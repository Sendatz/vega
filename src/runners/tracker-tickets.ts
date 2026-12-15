import type { ScoutSuggestion } from './scout.js';

export type Tracker = 'github' | 'linear';

type RecordValue = Record<string, unknown>;

function fail(reason: string): never {
  throw new Error(`Invalid tracker export: ${reason}`);
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function canonicalUrl(value: unknown, tracker: Tracker): value is string {
  if (!nonblank(value)) return false;
  if (/[?#\\\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return false;
    const structure = /^https:\/\/([^/]+)(\/[^?#]*)$/i.exec(value);
    const authority = structure?.[1];
    const path = structure?.[2];
    if (!authority || !path || authority.includes('@') || authority.includes(':') || authority.toLowerCase() !== url.hostname || url.pathname !== path) return false;
    decodeURI(path);
    if (tracker === 'github') return url.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/issues\/[1-9]\d*$/.test(path);
    return url.hostname === 'linear.app' && /^\/[^/]+\/issue\/[a-zA-Z0-9-]+(?:\/[^/]*)?$/.test(path);
  } catch {
    return false;
  }
}

function sameSuggestion(left: ScoutSuggestion, right: ScoutSuggestion): boolean {
  return left.title === right.title && left.evidence?.[0] === right.evidence?.[0];
}

function addSuggestion(rows: Map<string, ScoutSuggestion>, suggestion: ScoutSuggestion): void {
  const previous = rows.get(suggestion.id);
  if (previous && !sameSuggestion(previous, suggestion)) fail('conflicting duplicate id');
  if (!previous) rows.set(suggestion.id, suggestion);
}

function readGithub(data: unknown): readonly ScoutSuggestion[] {
  if (!Array.isArray(data)) fail('GitHub response must be an array');
  const pages: readonly unknown[] = data.length > 0 && data.every(Array.isArray) ? data.flat() : data;
  const rows = new Map<string, ScoutSuggestion>();
  const states = new Map<number, string>();
  for (const item of pages) {
    if (!isRecord(item)) fail('GitHub issue must be an object');
    if (Object.hasOwn(item, 'pull_request')) continue;
    if (item.state === 'closed') {
      if (Number.isSafeInteger(item.id) && typeof item.id === 'number' && item.id > 0) {
        const prior = states.get(item.id);
        if (prior && prior !== 'closed') fail('contradictory GitHub issue state');
        states.set(item.id, 'closed');
      }
      continue;
    }
    if (item.state !== 'open') fail('GitHub issue state must be open or closed');
    if (!Number.isSafeInteger(item.id) || typeof item.id !== 'number' || item.id <= 0) fail('GitHub issue id must be a positive safe integer');
    if (!nonblank(item.title)) fail('GitHub issue title must be nonblank');
    if (!canonicalUrl(item.html_url, 'github')) fail('GitHub issue URL is invalid');
    const prior = states.get(item.id);
    if (prior && prior !== 'open') fail('contradictory GitHub issue state');
    states.set(item.id, 'open');
    addSuggestion(rows, { id: `github:${item.id}`, title: item.title.trim(), evidence: [item.html_url] });
  }
  return [...rows.values()];
}

function linearPages(data: unknown): readonly unknown[] {
  if (!Array.isArray(data)) return [data];
  if (data.length === 0) fail('Linear response list must contain a page');
  return data;
}

function readLinear(data: unknown): readonly ScoutSuggestion[] {
  const pages = linearPages(data);
  const rows = new Map<string, ScoutSuggestion>();
  const states = new Map<string, string>();
  const cursors = new Set<string>();
  for (const [index, page] of pages.entries()) {
    if (!isRecord(page)) fail('Linear response must be an object');
    if (Array.isArray(page.errors) && page.errors.length > 0) fail('Linear response contains errors');
    if (Object.hasOwn(page, 'errors') && !Array.isArray(page.errors)) fail('Linear errors must be an array');
    if (!isRecord(page.data) || !isRecord(page.data.issues)) fail('Linear issues are missing');
    const issues = page.data.issues;
    if (!Array.isArray(issues.nodes) || !isRecord(issues.pageInfo)) fail('Linear page fields are malformed');
    const pageInfo = issues.pageInfo;
    if (typeof pageInfo.hasNextPage !== 'boolean') fail('Linear pagination flag is malformed');
    const finalPage = index === pages.length - 1;
    if (pageInfo.hasNextPage !== !finalPage) fail('Linear page list is truncated or has extra pages');
    if (pageInfo.hasNextPage) {
      if (!nonblank(pageInfo.endCursor)) fail('Linear next page cursor is missing');
      if (cursors.has(pageInfo.endCursor)) fail('Linear page cursor is repeated');
      cursors.add(pageInfo.endCursor);
    } else if (pageInfo.endCursor !== undefined && pageInfo.endCursor !== null && !nonblank(pageInfo.endCursor)) {
      fail('Linear final page cursor is malformed');
    }
    for (const item of issues.nodes) {
      if (!isRecord(item) || !nonblank(item.id) || !isRecord(item.state) || !nonblank(item.state.type)) fail('Linear issue fields are malformed');
      const id = item.id;
      const state = item.state.type;
      const knownStates = ['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate'];
      if (!knownStates.includes(state)) fail('Linear issue state is unknown');
      const archivedAt = item.archivedAt;
      if (archivedAt !== undefined && archivedAt !== null && !nonblank(archivedAt)) fail('Linear archive timestamp is malformed');
      const archived = typeof archivedAt === 'string';
      const previousState = states.get(id);
      const identity = `${state}:${archived ? 'archived' : 'active'}`;
      if (previousState && previousState !== identity) fail('contradictory Linear issue state');
      states.set(id, identity);
      if (state === 'completed' || state === 'canceled' || state === 'duplicate' || archived) continue;
      if (!/^[a-zA-Z0-9-]+$/.test(id)) fail('Linear issue id is invalid');
      if (!nonblank(item.title)) fail('Linear issue title must be nonblank');
      if (!canonicalUrl(item.url, 'linear')) fail('Linear issue URL is invalid');
      addSuggestion(rows, { id: `linear:${id}`, title: item.title.trim(), evidence: [item.url] });
    }
  }
  return [...rows.values()];
}

export function readTrackerTickets(tracker: Tracker, data: unknown): readonly ScoutSuggestion[] {
  if (tracker === 'github') return readGithub(data);
  if (tracker === 'linear') return readLinear(data);
  return fail('provider is unsupported');
}
