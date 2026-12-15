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
