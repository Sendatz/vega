import { isDeepStrictEqual } from 'node:util';
import type { PatternCheckDefinition, PolicyPackManifest } from '../types.js';
import { matchesPatternFiles } from './pattern-audit.js';
import { matchesPatternLine, validatePatternCheck } from './policy-pack.js';

const MAX_PATTERN_FILE_BYTES = 1024 * 1024;
const MAX_PATTERN_LINE_CHARS = 16_384;

export interface PatternBacktestSample {
  readonly file: string;
  readonly content: string;
  readonly expectMatch: boolean;
}

export interface PatternBacktestReport {
  readonly passed: boolean;
  readonly truePositives: number;
  readonly falseNegatives: number;
  readonly falsePositives: number;
  readonly trueNegatives: number;
  readonly failures: readonly { readonly file: string; readonly expected: boolean; readonly actual: boolean }[];
}

function matchesSample(rule: PatternCheckDefinition, { file, content }: PatternBacktestSample): boolean {
  if (content.length === 0 || Buffer.byteLength(content, 'utf8') > MAX_PATTERN_FILE_BYTES || content.includes('\0')) {
    return false;
  }
  if (!matchesPatternFiles(rule.files, file)) return false;
  return content.split(/\r?\n/).some((line) => line.length <= MAX_PATTERN_LINE_CHARS && matchesPatternLine(rule, line));
}

export function backtestPatternRule(
  rule: PatternCheckDefinition,
  samples: readonly PatternBacktestSample[],
): PatternBacktestReport {
  const disabled = rule.disabled === true;
  if (!disabled) validatePatternCheck(rule);
  const results = samples.map((sample) => ({
    file: sample.file,
    expected: sample.expectMatch,
    actual: !disabled && matchesSample(rule, sample),
  }));
  const count = (expected: boolean, actual: boolean): number =>
    results.filter((result) => result.expected === expected && result.actual === actual).length;
  const failures = results.filter((result) => result.expected !== result.actual);
  return {
    passed: failures.length === 0,
    truePositives: count(true, true),
    falseNegatives: count(true, false),
    falsePositives: count(false, true),
    trueNegatives: count(false, false),
    failures,
  };
}

function indexRulesById(rules: readonly PatternCheckDefinition[]): ReadonlyMap<string, PatternCheckDefinition> {
  const byId = new Map<string, PatternCheckDefinition>();
  for (const rule of rules) {
    const existing = byId.get(rule.id);
    if (existing !== undefined && !isDeepStrictEqual(existing, rule)) {
      throw new Error(`Pack has conflicting definitions for pattern check ${rule.id}`);
    }
    byId.set(rule.id, rule);
  }
  return byId;
}

export function promoteVerifiedPatternRule(
  manifest: PolicyPackManifest,
  candidate: PatternCheckDefinition,
  samples: readonly PatternBacktestSample[],
): PolicyPackManifest {
  if (!samples.some((sample) => sample.expectMatch) || !samples.some((sample) => !sample.expectMatch)) {
    throw new Error(`Pattern check ${candidate.id} needs at least one matching and one non-matching sample`);
  }
  const report = backtestPatternRule(candidate, samples);
  if (!report.passed) {
    throw new Error(
      `Pattern check ${candidate.id} failed its backtest: ${report.falseNegatives} false negatives, ${report.falsePositives} false positives`,
    );
  }
  const rules = manifest.filePatternChecks ?? [];
  const existing = indexRulesById(rules).get(candidate.id);
  if (existing === undefined) return { ...manifest, filePatternChecks: [...rules, candidate] };
  if (!isDeepStrictEqual(existing, candidate)) {
    throw new Error(`Pattern check ${candidate.id} already exists with a different definition`);
  }
  return manifest;
}
