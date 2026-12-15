export interface NoticeState {
  readonly target: string;
  readonly sha: string;
  readonly attempt: number;
  readonly decision: string;
}

export interface DeliveredNotice extends NoticeState {
  readonly receipt: 'acknowledged' | 'unconfirmed';
}

export type NoticeChange = 'new' | 'changed' | 'same' | 'stale';

export function classifyNotice(state: NoticeState, delivered: readonly DeliveredNotice[]): NoticeChange {
  let last: DeliveredNotice | undefined;
  for (const entry of delivered) if (entry.target === state.target) last = entry;
  if (last === undefined) return 'new';
  if (last.sha === state.sha && state.attempt < last.attempt) return 'stale';
  if (last.sha === state.sha && last.attempt === state.attempt && last.decision === state.decision) return 'same';
  return 'changed';
}

export interface NoticePlan {
  readonly notify: readonly NoticeState[];
  readonly delivered: readonly DeliveredNotice[];
}

interface NoticeHistory {
  maxAttempt: number;
  readonly decisionsByAttempt: Map<number, Set<string>>;
}

const terminalDecisions = ['passed', 'failed', 'cancelled', 'success', 'failure', 'healthy'];
const progressDecisions = new Set(['queued', 'pending', 'running', 'in_progress']);

export function planNotices(observed: readonly NoticeState[], delivered: readonly DeliveredNotice[]): NoticePlan {
  const notify: NoticeState[] = [];
  const working = [...delivered];
  const lastByTarget = new Map<string, DeliveredNotice>();
  const historyByTarget = new Map<string, Map<string, NoticeHistory>>();

  function index(entry: DeliveredNotice): void {
    lastByTarget.set(entry.target, entry);
    const historyBySha = historyByTarget.get(entry.target) ?? new Map<string, NoticeHistory>();
    historyByTarget.set(entry.target, historyBySha);
    const history = historyBySha.get(entry.sha) ?? {
      maxAttempt: -Infinity,
      decisionsByAttempt: new Map<number, Set<string>>(),
    };
    historyBySha.set(entry.sha, history);
    if (entry.attempt > history.maxAttempt) history.maxAttempt = entry.attempt;
    const decisions = history.decisionsByAttempt.get(entry.attempt) ?? new Set<string>();
    decisions.add(entry.decision);
    history.decisionsByAttempt.set(entry.attempt, decisions);
  }

  for (const entry of working) index(entry);
  for (const state of observed) {
    const last = lastByTarget.get(state.target);
    const change = classifyNotice(state, last === undefined ? [] : [last]);
    if (change === 'same' || change === 'stale') continue;

    const history = historyByTarget.get(state.target)?.get(state.sha);
    if (history !== undefined && state.attempt < history.maxAttempt) continue;
    const decisions = history?.decisionsByAttempt.get(state.attempt);
    if (decisions?.has(state.decision)) continue;
    if (decisions !== undefined && progressDecisions.has(state.decision) &&
      terminalDecisions.some((decision) => decisions.has(decision))) continue;

    const entry: DeliveredNotice = { ...state, receipt: 'unconfirmed' };
    notify.push(state);
    working.push(entry);
    index(entry);
  }

  return { notify, delivered: working };
}
