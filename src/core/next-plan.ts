import { planNotices } from './notice-state.js';
import { planPrWatchRound } from './pr-watch-plan.js';
import { parseRoundSnapshot } from './round-snapshot.js';
import { planWorkRound } from './work-round.js';

type WorkPlan = ReturnType<typeof planWorkRound>;
type WatchPlan = ReturnType<typeof planPrWatchRound>;
type NoticePlan = ReturnType<typeof planNotices>;

export type RoundStatus = 'ready' | 'inspect' | 'retry' | 'waiting' | 'blocked' | 'complete' | 'needs-work';
export type WaitingReason =
  | 'work-ready'
  | 'watch-due'
  | 'watch-pending'
  | 'watch-unavailable'
  | 'watch-failed'
  | 'watch-capacity'
  | 'notice-ready'
  | 'notice-unconfirmed'
  | 'running'
  | 'waiting-pr'
  | 'held'
  | 'candidates-blocked'
  | 'empty';

export interface NextRoundPlan {
  readonly schemaVersion: 1;
  readonly repo: string;
  readonly generation: number;
  readonly revision: number;
  readonly now: number;
  readonly readOnly: true;
  readonly work: WorkPlan;
  readonly watch: WatchPlan & { readonly readable: boolean };
  readonly notices: NoticePlan;
  readonly status: RoundStatus;
  readonly nextCheckAt: number | null;
  readonly waitingFor: readonly WaitingReason[];
}

export function planNextRound(value: unknown): NextRoundPlan {
  const input = parseRoundSnapshot(value);
  const work = planWorkRound(input.work);
  const watch = {
    ...planPrWatchRound(
      input.watch.previous,
      input.watch.targets ?? undefined,
      input.watch.reads,
      input.now,
      input.intervalMs,
      input.watchLimit,
    ),
    readable: input.watch.targets !== null,
  };
  const notices = planNotices(input.notices.observed, input.notices.delivered);
  const waitingFor: WaitingReason[] = [];
  const unconfirmedNotice = notices.delivered.some((notice) => notice.receipt === 'unconfirmed');
  const running = input.work.ledger.some((entry) => entry.state === 'running');
  const waitingPr = input.work.ledger.some((entry) => entry.state === 'waiting-pr');
  const held = input.work.ledger.some((entry) => entry.state === 'held');
  const candidatesBlocked = input.work.candidates.some((candidate) =>
    !input.work.ledger.some((entry) => entry.id === candidate.id));
  const overdue = watch.snapshot.entries.filter((entry) => entry.nextCheckAt <= input.now).length;

  if (work.first !== null) waitingFor.push('work-ready');
  if (watch.due.length > 0) waitingFor.push('watch-due');
  if (watch.snapshot.entries.length > 0) waitingFor.push('watch-pending');
  if (!watch.readable) waitingFor.push('watch-unavailable');
  if (watch.snapshot.entries.some((entry) => entry.reason === 'read-failed')) waitingFor.push('watch-failed');
  if (watch.readable && overdue > watch.due.length) waitingFor.push('watch-capacity');
  if (notices.notify.length > 0) waitingFor.push('notice-ready');
  if (unconfirmedNotice) waitingFor.push('notice-unconfirmed');
  if (running) waitingFor.push('running');
  if (waitingPr) waitingFor.push('waiting-pr');
  if (held) waitingFor.push('held');
  if (candidatesBlocked) waitingFor.push('candidates-blocked');

  const empty = input.work.candidates.length === 0 && input.work.ledger.length === 0 && input.work.queued.length === 0 &&
    watch.readable && input.watch.targets?.length === 0 && watch.snapshot.entries.length === 0 &&
    watch.snapshot.settled.length === 0 && notices.notify.length === 0 && !unconfirmedNotice;
  const finishedWork = input.work.ledger.every((entry) => entry.state === 'done') && !candidatesBlocked &&
    input.work.queued.length === 0 && watch.snapshot.entries.length === 0 && !unconfirmedNotice && notices.notify.length === 0;
  const hasFinishedWork = input.work.ledger.some((entry) => entry.state === 'done') || watch.snapshot.settled.length > 0;
  if (empty) waitingFor.push('empty');

  let status: RoundStatus;
  if (work.first !== null) status = 'ready';
  else if (watch.due.length > 0 || notices.notify.length > 0) status = 'inspect';
  else if (!watch.readable || watch.snapshot.entries.some((entry) => entry.reason === 'read-failed')) status = 'retry';
  else if (running || waitingPr || watch.snapshot.entries.length > 0) status = 'waiting';
  else if (held || unconfirmedNotice || candidatesBlocked) status = 'blocked';
  else if (hasFinishedWork && finishedWork) status = 'complete';
  else status = 'needs-work';

  const terminal = status === 'complete' || status === 'needs-work';
  const throttledWatch = !watch.readable || (input.watchLimit === 0 && watch.snapshot.entries.length > 0);
  const fallback = input.now + input.intervalMs;
  const nextCheckAt = terminal
    ? null
    : throttledWatch
      ? fallback
      : watch.nextCheckAt === null
        ? fallback
        : Math.max(input.now, watch.nextCheckAt);

  return {
    schemaVersion: 1,
    repo: input.repo,
    generation: input.generation,
    revision: input.revision,
    now: input.now,
    readOnly: true,
    work,
    watch,
    notices,
    status,
    nextCheckAt,
    waitingFor,
  };
}
