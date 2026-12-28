import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseWorkSplitSpecs } from './core/work-split-plan.js';
import { persistWorkSplit, splitProgress } from './core/work-split-store-update.js';
import {
  formatTaskDisplayId, formatTaskLabel, hasRegisteredFixedTests, isOpenWorkItem, latestScopeDecision,
  loadWorkStore, needsWorkSplit, resolveWorkItem, type NewWork,
} from './core/work.js';
import type { WorkBinding, WorkItem, WorkNext, WorkSplitFields, WorkStore } from './types.js';

export interface SplitCliArgs {
  readonly cwd: string;
  readonly positionals: readonly string[];
  readonly commandArgs: readonly string[];
  readonly value: (name: string) => string | undefined;
  readonly flag: (name: string) => boolean;
  readonly readStdin: () => Promise<string>;
  readonly print: (data: unknown, text?: string) => void;
}

export interface IsolatedSplitWorktree {
  readonly worktreeRoot: string;
  readonly branch: string;
  readonly baseSha: string;
}

export interface TaskSplitPorts<TWorktree extends IsolatedSplitWorktree = IsolatedSplitWorktree> {
  readonly storePath: string;
  readonly reconcileTarget: (rawId: string) => Promise<WorkStore>;
  readonly resolveBase: (explicitRef: string) => Promise<{ readonly baseRef: string; readonly baseSha: string }>;
  readonly resolveExternalBinding: (wt: string, branch: string | undefined, baseRef: string, baseSha: string) => Promise<WorkBinding>;
  readonly createWorktree: (input: { readonly jobId: string; readonly baseSha: string; readonly branch?: string }) => Promise<TWorktree>;
  readonly removeWorktree: (worktree: TWorktree, deleteBranch: boolean) => Promise<void>;
  readonly now?: () => string;
}

const DISALLOWED_FLAGS = ['bug', 'change', 'pass', 'pass-with-notes', 'pass-notes', 'fail', 'accept-passing-base', 'allow-pass', 'stacked', 'auto-merge', 'merge', 'merge-commit', 'merge-queue', 'risk-auto', 'dry-run'] as const;
const DISALLOWED_OPTIONS = ['expected-result', 'contract', 'owner', 'model', 'harness', 'branch', 'worktree', 'timeout-ms', 'test-mode', 'max-diff-lines', 'hard-max-diff-lines', 'by', 'summary', 'finding', 'proof', 'expires-at', 'scope-target', 'scope-decision', 'scope-reason', 'mode', 'trunk', 'reason', 'note', 'tasks'] as const;

function findItemOrThrow(store: WorkStore, rawId: string): WorkItem {
  const found = resolveWorkItem(store, rawId);
  if (found !== undefined) return found;
  const openIds = store.items.filter(isOpenWorkItem).map(({ id }) => formatTaskDisplayId(id));
  throw new Error(`No task ${rawId}.${openIds.length > 0 ? ` Open tasks: ${openIds.join(', ')}.` : ''}`);
}

function validateSplitCliArgs(args: SplitCliArgs): { readonly rawId: string; readonly source: string; readonly defaultBase?: string } {
  if (args.commandArgs.length > 0) throw new Error('svega task split does not take a command payload.');
  if (args.positionals.length > 2) throw new Error(`Unexpected argument: ${args.positionals.slice(2).join(' ')}`);
  const badFlag = DISALLOWED_FLAGS.find((name) => args.flag(name));
  if (badFlag !== undefined) throw new Error(`svega task split does not take --${badFlag}.`);
  const badOpt = DISALLOWED_OPTIONS.find((name) => args.value(name) !== undefined);
  if (badOpt !== undefined) throw new Error(`svega task split does not take --${badOpt}.`);
  const rawId = args.positionals[1]?.trim();
  if (!rawId) throw new Error('Task ID is required');
  const source = args.value('children')?.trim();
  if (!source) throw new Error('--children is required');
  const rawBase = args.value('base');
  const defaultBase = rawBase?.trim();
  if (rawBase !== undefined && !defaultBase) throw new Error('--base requires a non-empty ref');
  return { rawId, source, ...(defaultBase === undefined ? {} : { defaultBase }) };
}

function fixedTestReplan(item: WorkItem): string {
  const id = formatTaskDisplayId(item.id);
  return `${id} has registered fixed tests and cannot be split. Commit its current work on ${item.binding.branch}, stop ${id}, then create separate tasks, each with its own test pair.`;
}

export function projectSplitNextAction(store: WorkStore, item: WorkItem, action: WorkNext): WorkNext {
  if (item.stage !== 'in-progress' || !needsWorkSplit(item)) return action;
  const displayId = formatTaskDisplayId(item.id);
  if (hasRegisteredFixedTests(item)) return { ...action, action: fixedTestReplan(item) };
  const linked = item as WorkItem & WorkSplitFields;
  if (linked.splitInto === undefined) return { ...action, command: `svega task split ${displayId} --children <file|->` };
  try {
    const progress = splitProgress(store, item.id);
    const childList = progress.childIds.map(formatTaskDisplayId).join(', ');
    const base = { id: action.id, title: action.title, stage: action.stage, ...(action.stageLabel === undefined ? {} : { stageLabel: action.stageLabel }) };
    return progress.complete
      ? { ...base, actor: 'owner', action: `all split children merged (${childList}); stop parent ${displayId}`, command: `svega task stop ${displayId} --reason user-requested-stop --note "completed via split children"` }
      : { ...base, actor: 'none', action: `split into ${childList} (waiting on ${progress.pendingLeafIds.map(formatTaskDisplayId).join(', ')})` };
  } catch {
    return action;
  }
}

export async function runTaskSplit<TWorktree extends IsolatedSplitWorktree>(args: SplitCliArgs, ports: TaskSplitPorts<TWorktree>): Promise<number> {
  const { rawId, source, defaultBase } = validateSplitCliArgs(args);
  const specs = parseWorkSplitSpecs(source === '-' ? await args.readStdin() : await readFile(resolve(args.cwd, source), 'utf8'));
  const store = await ports.reconcileTarget(rawId);
  const parent = findItemOrThrow(store, rawId);
  const displayId = formatTaskDisplayId(parent.id);
  const decision = latestScopeDecision(parent);
  if (decision?.decision !== 'split' || decision.target.taskId !== parent.id || decision.target.ownerId !== parent.ownerId) {
    throw new Error(`${displayId} has no current independent split decision. Record a --fail review with --scope-decision split first.`);
  }
  if (parent.stage !== 'in-progress' || parent.activeRun !== undefined) {
    throw new Error(`Cannot split ${displayId} in stage ${parent.stage}${parent.activeRun === undefined ? '' : ' while a run is active'}.`);
  }
  if (hasRegisteredFixedTests(parent)) throw new Error(fixedTestReplan(parent));
  const linkedParent = parent as WorkItem & WorkSplitFields;
  if (linkedParent.splitInto !== undefined && specs.some((spec) => spec.worktree === undefined)) {
    throw new Error(`${displayId} is already split into ${linkedParent.splitInto.childIds.map(formatTaskDisplayId).join(', ')}.`);
  }
  const occupiedBranches = new Set(store.items.filter((e) => e.id === parent.id || isOpenWorkItem(e)).map((e) => e.binding.branch));
  const createdWorktrees: Array<{ readonly isolated: TWorktree; readonly deleteBranch: boolean }> = [];
  try {
    const children: NewWork[] = [];
    for (let index = 0; index < specs.length; index += 1) {
      const spec = specs[index];
      if (spec === undefined) continue;
      const requestedBase = spec.base ?? defaultBase;
      const base = requestedBase === undefined ? { baseRef: parent.binding.baseRef, baseSha: parent.binding.baseSha } : await ports.resolveBase(requestedBase);
      let binding: WorkBinding;
      if (spec.worktree !== undefined) {
        binding = await ports.resolveExternalBinding(spec.worktree, spec.branch, base.baseRef, base.baseSha);
      } else {
        if (spec.branch !== undefined && occupiedBranches.has(spec.branch)) throw new Error(`Branch ${spec.branch} is already bound to an active task.`);
        const isolated = await ports.createWorktree({ jobId: `${parent.id}-split-${index + 1}`, baseSha: base.baseSha, ...(spec.branch === undefined ? {} : { branch: spec.branch }) });
        createdWorktrees.push({ isolated, deleteBranch: spec.branch === undefined });
        occupiedBranches.add(isolated.branch);
        binding = { ownership: 'vega', worktreeRoot: isolated.worktreeRoot, branch: isolated.branch, baseRef: base.baseRef, baseSha: isolated.baseSha };
      }
      const identity = spec.model !== undefined
        ? { model: spec.model, ...(spec.harness === undefined ? {} : { harness: spec.harness }) }
        : { ...(parent.model === undefined ? {} : { model: parent.model }), ...(parent.harness === undefined ? {} : { harness: parent.harness }) };
      children.push({ title: spec.title, kind: spec.kind ?? parent.kind, contract: spec.contract, ownerId: spec.ownerId ?? parent.ownerId, ...identity, binding });
    }
    const progress = await persistWorkSplit(ports.storePath, parent.id, decision.target.headSha, children, ports.now?.() ?? new Date().toISOString());
    const updatedStore = await loadWorkStore(ports.storePath);
    const updatedParent = findItemOrThrow(updatedStore, parent.id);
    const childItems = progress.childIds.map((id) => findItemOrThrow(updatedStore, id));
    const lines = [
      `Split ${formatTaskLabel(updatedParent)} into ${childItems.length} child tasks:`,
      ...childItems.map((c) => `  ${formatTaskLabel(c)} (${c.binding.branch} -> ${c.binding.worktreeRoot})`),
      'next: svega task next',
    ];
    args.print({ parent: updatedParent, children: childItems, progress, next: 'svega task next' }, lines.join('\n'));
    return 0;
  } catch (error) {
    await Promise.all(createdWorktrees.map(({ isolated, deleteBranch }) => ports.removeWorktree(isolated, deleteBranch).catch(() => undefined)));
    throw error;
  }
}
