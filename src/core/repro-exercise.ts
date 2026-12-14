import { basename } from 'node:path/win32';
import type { TestExecutionEvidence } from '../types.js';
import { nodeReproMode } from './repro-node-mode.js';

type CommandKind = 'test' | 'ineligible' | 'script';

function commandKind(command: readonly string[]): CommandKind {
  const [first = '', ...args] = command;
  const executable = basename(first);
  if (executable.trim() === '') return 'ineligible';
  if (/^node(?:\.exe)?$/.test(executable)) {
    const mode = nodeReproMode(args);
    return mode === 'syntax' ? 'ineligible' : mode;
  }
  const runsTests = /^(?:jest|vitest)$/.test(executable)
    || (/^(?:npm|pnpm|yarn|bun|npx|bunx)$/.test(executable)
      && args.some((arg) => /^(?:jest|vitest|t|test(?::.*)?)$/.test(arg)));
  return runsTests ? 'test' : 'script';
}

export function reproExercises(
  command: readonly string[],
  observed: TestExecutionEvidence,
  needsReport: boolean,
): boolean {
  const kind = commandKind(command);
  if (kind === 'ineligible') return false;
  if (observed.status === 'success') return true;
  if (needsReport || kind !== 'script' || observed.status !== 'unknown') return false;
  const { total, passed, failed, skipped, cancelled } = observed;
  return [total, passed, failed, skipped, cancelled].every((count) => count === undefined);
}
