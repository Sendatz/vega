import { basename } from 'node:path';
import { compareBudgetObservations, observationFromStructuralInventory } from '../core/test-budget.js';
import { collectRevisionTestInventory, collectWorkingTreeTestInventory } from '../core/test-inventory.js';
import type { TestBudgetAdapter, TestBudgetPlan, TestBudgetRunReport } from '../types.js';

export interface DirectNodeTestLaunch {
  readonly executable: string;
  readonly nodeArgs: readonly string[];
  readonly explicitFiles: readonly string[];
  readonly stdoutReporter: 'tap' | 'spec';
}

const shellMetachar = /[|&;<>()$`*?[\]~\r\n\0]/;
const flagsWithValue = new Set([
  '--import', '-r', '--require', '--conditions', '-C', '--test-name-pattern', '--test-skip-pattern',
  '--test-reporter', '--test-reporter-destination', '--test-concurrency', '--test-timeout',
]);
const unsupportedInlineFlags = new Set(['-e', '--eval', '-p', '--print', '--check', '-c', '--interactive', '-i']);

function tokenizeSimpleCommand(command: string): readonly string[] | undefined {
  const trimmed = command.trim();
  if (trimmed === '' || shellMetachar.test(trimmed)) return undefined;
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === undefined) break;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"') {
        const next = trimmed[++i];
        if (next === undefined) return undefined;
        current += next;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\') return undefined;
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote !== null) return undefined;
  if (hasToken) tokens.push(current);
  return tokens.length > 0 ? tokens : undefined;
}

export function parseDirectNodeTestInvocation(
  command: string,
  env: NodeJS.ProcessEnv,
): DirectNodeTestLaunch | undefined {
  if (env.NODE_OPTIONS !== undefined && env.NODE_OPTIONS.trim() !== '') return undefined;
  const tokens = tokenizeSimpleCommand(command);
  if (tokens === undefined || tokens.length < 2) return undefined;
  const rawExec = tokens[0];
  if (rawExec === undefined) return undefined;
  const baseName = basename(rawExec);
  if (rawExec !== process.execPath && baseName !== 'node' && baseName !== 'node.exe') return undefined;
  const executable = baseName === 'node' ? process.execPath : rawExec;

  const rest = tokens.slice(1);
  if (!rest.includes('--test')) return undefined;

  const nodeArgs: string[] = [];
  const explicitFiles: string[] = [];
  let stdoutReporter: 'tap' | 'spec' = 'tap';

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) break;
    if (unsupportedInlineFlags.has(arg) || arg.startsWith('--eval=') || arg.startsWith('--print=')) {
      return undefined;
    }
    if (arg.startsWith('--test-shard')) return undefined;
    if (arg === '--test-reporter') {
      const val = rest[++i];
      if (val === undefined) return undefined;
      if (val === 'spec') stdoutReporter = 'spec';
      else if (val === 'tap') stdoutReporter = 'tap';
      else return undefined;
      continue;
    }
    if (arg.startsWith('--test-reporter=')) {
      const val = arg.slice('--test-reporter='.length);
      if (val === 'spec') stdoutReporter = 'spec';
      else if (val === 'tap') stdoutReporter = 'tap';
      else return undefined;
      continue;
    }
    if (flagsWithValue.has(arg)) {
      const val = rest[++i];
      if (val === undefined) return undefined;
      nodeArgs.push(arg, val);
      continue;
    }
    if (arg.startsWith('-')) {
      nodeArgs.push(arg);
      continue;
    }
    explicitFiles.push(arg);
  }

  return { executable, nodeArgs, explicitFiles, stdoutReporter };
}

export async function evaluateOpaqueCommandBudgetBoundary(
  worktreeRoot: string,
  plan: TestBudgetPlan,
  rawCommand: string,
): Promise<{ readonly budget: TestBudgetRunReport; readonly blockingMessage?: string }> {
  const configuredAdapter: TestBudgetAdapter = plan.budget.adapter ?? 'auto';
  const headInventory = await collectWorkingTreeTestInventory(worktreeRoot);
  if (configuredAdapter !== 'auto' && configuredAdapter !== 'generic') {
    const reason = `${plan.mode}: command "${rawCommand}" cannot be certified by required adapter "${configuredAdapter}"`;
    return {
      budget: {
        mode: plan.mode,
        adapter: configuredAdapter,
        observed: false,
        decision: { kind: 'incomplete', reasons: [reason] },
        totalUnits: headInventory.totalUnits,
      },
      blockingMessage: `test-budget incomplete: ${reason}`,
    };
  }

  const baseInventory = plan.baseSha !== undefined
    ? await collectRevisionTestInventory(worktreeRoot, plan.baseSha).catch(() => headInventory)
    : headInventory;

  const baseObs = observationFromStructuralInventory(baseInventory);
  const headObs = observationFromStructuralInventory(headInventory);

  const hasRuntimeRequire = Object.keys(plan.budget.require ?? {}).some((k) => k !== 'units' && k !== 'sourceBytes');
  const decision = compareBudgetObservations({
    mode: plan.mode,
    budget: plan.budget,
    scope: hasRuntimeRequire ? 'review' : 'structural',
    baseInventory,
    headInventory,
    baseObservation: baseObs,
    headObservation: headObs,
  });

  if (decision.kind === 'violation') {
    return {
      budget: {
        mode: plan.mode,
        adapter: 'generic',
        observed: false,
        decision,
        totalUnits: headInventory.totalUnits,
      },
      blockingMessage: decision.findings.map((f) => `${f.message}${f.fixHint ? `\n  ${f.fixHint}` : ''}`).join('\n'),
    };
  }

  if (decision.kind === 'incomplete') {
    const reasons = decision.reasons.map((r) => `${r} (opaque command "${rawCommand}" provides no runtime observer)`);
    return {
      budget: {
        mode: plan.mode,
        adapter: 'generic',
        observed: false,
        decision: { kind: 'incomplete', reasons },
        totalUnits: headInventory.totalUnits,
      },
      blockingMessage: reasons.map((r) => `test-budget incomplete: ${r}`).join('\n'),
    };
  }

  return {
    budget: {
      mode: plan.mode,
      adapter: 'generic',
      observed: false,
      decision,
      totalUnits: headInventory.totalUnits,
    },
  };
}
