import type { GateSeverity, PatternCheckDefinition, RatchetMode } from '../types.js';
import { validatePatternCheck } from './policy-pack.js';

export interface PatternRuleInput {
  readonly id: string;
  readonly pattern: string;
  readonly reason: string;
  readonly isRegex?: boolean;
  readonly files?: string;
  readonly severity?: GateSeverity;
  readonly suggestedFix?: string;
  readonly ratchetMode?: RatchetMode;
}

function requireNonBlank(value: string, field: string): string {
  if (value.trim() === '') throw new Error(`Pattern rule ${field} must be non-empty`);
  return value;
}

function normalizeFiles(files: string): string {
  const entries = files.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
  return requireNonBlank(entries.join(', '), 'files');
}

export function synthesizePatternRule(input: PatternRuleInput): PatternCheckDefinition {
  const { id, pattern, reason, isRegex, files, severity, suggestedFix, ratchetMode } = input;
  const rule: PatternCheckDefinition = {
    id: requireNonBlank(id, 'id'),
    pattern: requireNonBlank(pattern, 'pattern'),
    reason: requireNonBlank(reason, 'reason'),
    ...(isRegex === undefined ? {} : { isRegex }),
    ...(files === undefined ? {} : { files: normalizeFiles(files) }),
    ...(severity === undefined ? {} : { severity }),
    ...(suggestedFix === undefined ? {} : { suggestedFix: requireNonBlank(suggestedFix, 'suggestedFix') }),
    ...(ratchetMode === undefined ? {} : { ratchetMode }),
  };
  validatePatternCheck(rule);
  return rule;
}
