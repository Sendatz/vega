export interface CompleteCounts {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly cancelled: number;
}

export type TapCountKey = 'tests' | 'pass' | 'fail' | 'cancelled' | 'skipped' | 'todo';

export interface TapDraft {
  readonly tests?: number;
  readonly suites?: number;
  readonly pass?: number;
  readonly fail?: number;
  readonly cancelled?: number;
  readonly skipped?: number;
  readonly todo?: number;
}

export function integer(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function isTapCountKey(value: string): value is TapCountKey {
  return value === 'tests' || value === 'pass' || value === 'fail'
    || value === 'cancelled' || value === 'skipped' || value === 'todo';
}

export function nextTapKey(draft: TapDraft): TapCountKey | undefined {
  if (draft.tests === undefined) return 'tests';
  if (draft.pass === undefined) return 'pass';
  if (draft.fail === undefined) return 'fail';
  if (draft.cancelled === undefined) return 'cancelled';
  if (draft.skipped === undefined) return 'skipped';
  if (draft.todo === undefined) return 'todo';
  return undefined;
}

function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function completeTapCounts(draft: TapDraft): CompleteCounts | undefined {
  const { tests, pass, fail, cancelled, skipped, todo } = draft;
  if (tests === undefined || pass === undefined || fail === undefined
    || cancelled === undefined || skipped === undefined || todo === undefined) return undefined;
  if (![tests, draft.suites ?? 0, pass, fail, cancelled, skipped, todo].every(isCount)) return undefined;
  if (tests !== pass + fail + cancelled + skipped + todo) return undefined;
  return { total: tests, passed: pass, failed: fail, skipped: skipped + todo, cancelled };
}

export function hasTapFrame(output: string): boolean {
  const [firstLine] = output.replace(/^\n*(?:> [^\n]*\n){2,}\n*/, '').split('\n');
  return firstLine !== undefined && firstLine.trim() === 'TAP version 13'
    && /^\s*\d+\.\.\d+\s*$/m.test(output);
}
