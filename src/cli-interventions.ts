import {
  addRegression,
  endIntervention,
  interventionFile,
  loadRecords,
  regressionFile,
  startIntervention,
  updateRecords,
  type RecordFile,
} from './core/intervention-store.js';
import { loadWorkStore, resolveWorkItem } from './core/work.js';
import type { WorkItem } from './types.js';

export type TaskRecordAction = 'intervention' | 'record-regression' | 'regressions';

export interface TaskRecordArgs {
  readonly positionals: readonly string[];
  readonly value: (name: string) => string | undefined;
  readonly print: (data: unknown, text?: string) => void;
}

export interface TaskRecordState {
  readonly storePath: string;
  readonly evidenceDir: string;
}

const RECORD_OPTIONS = ['by', 'at', 'id', 'outcome', 'cause', 'reason', 'detected-at', 'merged-at', 'pr', 'fix-pr', 'revert-sha', 'summary'];

function assertInvocation(args: TaskRecordArgs, operands: number, allowed: readonly string[]): void {
  const extra = args.positionals.slice(operands);
  if (extra.length > 0) throw new Error(`Unexpected argument: ${extra.join(' ')}`);
  const rejected = RECORD_OPTIONS.find((name) => !allowed.includes(name) && args.value(name) !== undefined);
  if (rejected !== undefined) throw new Error(`--${rejected} is not valid for this task command`);
}

function required(value: string | undefined, label: string): string {
  if (value === undefined || value.trim() === '') throw new Error(`${label} is required`);
  return value;
}

async function findTask(state: TaskRecordState, rawId: string | undefined): Promise<WorkItem> {
  const id = required(rawId, 'Task ID');
  const item = resolveWorkItem(await loadWorkStore(state.storePath), id);
  if (item === undefined) throw new Error(`Task not found: ${id}`);
  return item;
}

async function listRecords<T extends { readonly id: string; readonly taskId: string }>(
  args: TaskRecordArgs,
  state: TaskRecordState,
  file: RecordFile<T>,
  rawId: string | undefined,
  describe: (item: T) => string,
  label: string,
): Promise<number> {
  const taskId = rawId === undefined ? undefined : (await findTask(state, rawId)).id;
  const { available, items } = await loadRecords(state.evidenceDir, file);
  const selected = items.filter((item) => taskId === undefined || item.taskId === taskId);
  const empty = available ? `No ${label} match.` : `No ${label} have been recorded.`;
  args.print({ available, items: selected }, selected.map(describe).join('\n') || empty);
  return 0;
}

async function intervention(args: TaskRecordArgs, state: TaskRecordState): Promise<number> {
  const [, verb, rawId] = args.positionals;
  if (verb === 'list') {
    assertInvocation(args, 3, []);
    return listRecords(args, state, interventionFile, rawId,
      (item) => `${item.id} ${item.taskId} ${item.operator} ${item.startedAt} ${item.outcome ?? 'open'}`, 'interventions');
  }
  if (verb !== 'start' && verb !== 'end') throw new Error('Intervention action must be one of start, end, list');
  assertInvocation(args, 3, verb === 'start' ? ['by', 'reason', 'cause', 'at'] : ['id', 'by', 'outcome', 'cause', 'reason', 'at']);
  const operator = verb === 'start' ? required(args.value('by'), '--by') : args.value('by');
  const taskId = (await findTask(state, rawId)).id;
  const input = { taskId, at: args.value('at') ?? new Date().toISOString(), reason: args.value('reason'), causeId: args.value('cause') };
  const item = await updateRecords(state.evidenceDir, interventionFile, (items) => verb === 'start'
    ? startIntervention(items, { ...input, operator: required(operator, '--by') })
    : endIntervention(items, { ...input, operator, id: args.value('id'), outcome: args.value('outcome') }));
  args.print(item, verb === 'start'
    ? `Started ${item.id} on ${taskId}.`
    : `Ended ${item.id} on ${taskId}: ${item.outcome} after ${item.durationMs}ms.`);
  return 0;
}

async function recordRegression(args: TaskRecordArgs, state: TaskRecordState): Promise<number> {
  assertInvocation(args, 2, ['by', 'detected-at', 'merged-at', 'pr', 'cause', 'fix-pr', 'revert-sha', 'summary']);
  const reportedBy = required(args.value('by'), '--by');
  const task = await findTask(state, args.positionals[1]);
  if (task.stage !== 'merged') throw new Error(`Regressions can only be recorded on merged tasks; ${task.id} is ${task.stage}`);
  const item = await updateRecords(state.evidenceDir, regressionFile, (items) => addRegression(items, {
    taskId: task.id,
    reportedBy,
    detectedAt: args.value('detected-at') ?? new Date().toISOString(),
    landing: task.landing,
    taskPr: task.pr,
    mergedAt: args.value('merged-at'),
    pr: args.value('pr'),
    causeId: args.value('cause'),
    fixPr: args.value('fix-pr'),
    revertSha: args.value('revert-sha'),
    summary: args.value('summary'),
  }));
  args.print(item, `Recorded ${item.id} on ${task.id}.`);
  return 0;
}

export async function runTaskRecords(action: TaskRecordAction, args: TaskRecordArgs, state: TaskRecordState): Promise<number> {
  if (action === 'intervention') return intervention(args, state);
  if (action === 'record-regression') return recordRegression(args, state);
  assertInvocation(args, 2, []);
  return listRecords(args, state, regressionFile, args.positionals[1],
    (item) => `${item.id} ${item.taskId} detected ${item.detectedAt} ${item.causeId ?? ''}`.trimEnd(), 'regressions');
}
