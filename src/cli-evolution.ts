import {
  addStructuralFix,
  backtestFile,
  EVOLUTION_LAYERS,
  loadRecords,
  structuralFixFile,
  updateRecords,
  type DetectorBacktest,
  type RecordFile,
  type StructuralFix,
} from './core/evolution-store.js';

export type PackEvolutionAction = 'backtests' | 'record-fix' | 'fixes';

export interface PackEvolutionArgs {
  readonly positionals: readonly string[];
  readonly value: (name: string) => string | undefined;
  readonly flag: (name: string) => boolean;
  readonly print: (data: unknown, text?: string) => void;
}

export interface PackEvolutionState {
  readonly evidenceDir: string;
}

const EVOLUTION_OPTIONS = ['rule', 'cause', 'layer', 'by', 'at', 'summary', 'pr', 'commit', 'id', 'reason', 'samples', 'promote'];

function assertInvocation(args: PackEvolutionArgs, allowed: readonly string[]): void {
  const extra = args.positionals.slice(1);
  if (extra.length > 0) throw new Error(`Unexpected argument: ${extra.join(' ')}`);
  const rejected = EVOLUTION_OPTIONS.find((name) => !allowed.includes(name) && args.value(name) !== undefined)
    ?? (args.flag('no-record') ? 'no-record' : undefined);
  if (rejected !== undefined) throw new Error(`--${rejected} is not valid for this pack command`);
}

function required(value: string | undefined, label: string): string {
  if (value === undefined || value.trim() === '') throw new Error(`${label} is required`);
  return value;
}

async function listRecords<T extends { readonly id: string }>(
  args: PackEvolutionArgs,
  state: PackEvolutionState,
  file: RecordFile<T>,
  matches: (item: T) => boolean,
  describe: (item: T) => string,
  label: string,
): Promise<number> {
  const { available, items } = await loadRecords<T>(state.evidenceDir, file);
  const selected = items.filter(matches);
  const empty = available ? `No ${label} match.` : `No ${label} have been recorded.`;
  args.print({ available, items: selected }, selected.map(describe).join('\n') || empty);
  return 0;
}

async function recordFix(args: PackEvolutionArgs, state: PackEvolutionState): Promise<number> {
  assertInvocation(args, ['cause', 'layer', 'by', 'summary', 'rule', 'pr', 'commit', 'at']);
  const input = {
    causeId: required(args.value('cause'), '--cause'),
    layer: required(args.value('layer'), '--layer'),
    recordedBy: required(args.value('by'), '--by'),
    summary: required(args.value('summary'), '--summary'),
    recordedAt: args.value('at') ?? new Date().toISOString(),
    ruleId: args.value('rule'),
    pr: args.value('pr'),
    commitSha: args.value('commit'),
  };
  const item = await updateRecords(state.evidenceDir, structuralFixFile, (items) => addStructuralFix(items, input));
  args.print(item, `Recorded ${item.id} (${item.layer}) for ${item.causeId}.`);
  return 0;
}

export async function runPackEvolution(action: PackEvolutionAction, args: PackEvolutionArgs, state: PackEvolutionState): Promise<number> {
  if (action === 'record-fix') return recordFix(args, state);
  const cause = args.value('cause');
  if (action === 'backtests') {
    assertInvocation(args, ['rule', 'cause']);
    const rule = args.value('rule');
    return listRecords<DetectorBacktest>(args, state, backtestFile,
      (item) => (rule === undefined || item.ruleId === rule) && (cause === undefined || item.causeId === cause),
      (item) => `${item.id} ${item.ruleId} ${item.recordedAt} ${item.passed ? 'passed' : 'failed'} fp=${item.falsePositives}/${item.sampleCount}${item.promoted ? ' promoted' : ''}${item.causeId ? ` ${item.causeId}` : ''}`,
      'backtests');
  }
  assertInvocation(args, ['cause', 'layer']);
  const layer = args.value('layer');
  if (layer !== undefined && !EVOLUTION_LAYERS.some((candidate) => candidate === layer)) {
    throw new Error(`--layer must be one of ${EVOLUTION_LAYERS.join(', ')}`);
  }
  return listRecords<StructuralFix>(args, state, structuralFixFile,
    (item) => (cause === undefined || item.causeId === cause) && (layer === undefined || item.layer === layer),
    (item) => `${item.id} ${item.causeId} ${item.layer} ${item.recordedAt} ${item.summary}`,
    'structural fixes');
}
