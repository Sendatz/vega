import { posix } from 'node:path';
import type { EnforcementTargetLevel, MistakeEvidence } from '../types.js';
import { matchesProtectedPath } from './policy-pack.js';

export interface CorrectionEvidence extends MistakeEvidence {
  readonly invariant?: string;
  readonly feature?: string;
  readonly repro?: string;
}

export interface CorrectionFields {
  readonly invariant?: string;
  readonly feature?: string;
  readonly repro?: string;
}

export const interventionLadder: readonly EnforcementTargetLevel[] =
  ['architecture', 'type', 'lint-or-check', 'test', 'guard', 'prose'];

export type CauseBasis = 'invariant' | 'mechanical' | 'directory-fallback';
export type CauseConfidence = 'high' | 'medium' | 'low';
export type ReplayVerdict = 'caught' | 'missed' | 'false-positive' | 'inconclusive';
export type ReplayExampleVerdict = 'caught' | 'missed' | 'false-positive' | 'clean';

export type ReplayDetector =
  | { readonly kind: 'path'; readonly pattern: string; readonly matchMode: 'exact' | 'prefix' | 'segment' | 'glob' | 'auto' }
  | { readonly kind: 'command'; readonly match: string };

export interface ReplayExample {
  readonly kind: 'path' | 'command';
  readonly text: string;
  readonly violating: boolean;
}

export interface ReplayResult extends ReplayExample {
  readonly verdict: ReplayExampleVerdict;
}

export interface ReplayEvidence {
  readonly verdict: ReplayVerdict;
  readonly basis: 'tracked-neighbor-heuristic';
  readonly reason?: string;
  readonly results: readonly ReplayResult[];
}

export interface CauseOccurrence {
  readonly source: MistakeEvidence['source'];
  readonly ref: string;
  readonly summary: string;
  readonly files: readonly string[];
  readonly features: readonly string[];
  readonly repros?: readonly string[];
}

export interface ReplayCoverage {
  readonly totalOccurrences: number;
  readonly representedOccurrences: number;
  readonly uncoveredRefs: readonly string[];
}

export interface RecurringCause {
  readonly id: string;
  readonly invariant?: string;
  readonly basis: CauseBasis;
  readonly confidence: CauseConfidence;
  readonly count: number;
  readonly features: readonly string[];
  readonly repros: readonly string[];
  readonly recommendedLevel: EnforcementTargetLevel;
  readonly interventions: readonly EnforcementTargetLevel[];
  readonly occurrences: readonly CauseOccurrence[];
  readonly sourceRefs: readonly string[];
  readonly replay: ReplayEvidence;
  readonly coverage: ReplayCoverage;
}

export type GroupedCause = Omit<RecurringCause, 'coverage'>;

export const replayBasis = 'tracked-neighbor-heuristic' as const;

const stableId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const trailerLine = /^(Invariant|Feature|Repro):[ \t]*(.*?)[ \t]*$/i;

function validRepro(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !/\p{Cc}/u.test(value);
}

export function sanitizeCorrectionFields(fields: { readonly [K in keyof CorrectionFields]?: unknown }): CorrectionFields {
  const pick = (value: unknown, valid: (text: string) => boolean) =>
    typeof value === 'string' && valid(value.trim()) ? value.trim() : undefined;
  const invariant = pick(fields.invariant, (text) => stableId.test(text));
  if (invariant === undefined) return {};
  const feature = pick(fields.feature, (text) => stableId.test(text));
  const repro = pick(fields.repro, validRepro);
  return { invariant, ...(feature === undefined ? {} : { feature }), ...(repro === undefined ? {} : { repro }) };
}

export function parseCorrectionTrailers(trailerBlock: string): CorrectionFields {
  const found: { invariant?: string; feature?: string; repro?: string } = {};
  for (const line of trailerBlock.split(/\r?\n/)) {
    const match = trailerLine.exec(line);
    const key = match?.[1]?.toLowerCase();
    if (match === null || (key !== 'invariant' && key !== 'feature' && key !== 'repro')) continue;
    found[key] ??= match[2] ?? '';
  }
  return sanitizeCorrectionFields(found);
}

type Occurrence = { readonly entry: CorrectionEvidence }
  & Record<'keys' | 'files' | 'refs' | 'features' | 'repros', Set<string>>;

export function groupByInvariant(evidence: readonly CorrectionEvidence[], minOccurrences: number): readonly GroupedCause[] {
  const groups = new Map<string, Set<Occurrence>>();
  for (const entry of evidence) {
    if (entry.invariant === undefined) continue;
    const origin = entry.source === 'git-revert' || entry.source === 'git-fix' ? 'git' : 'trail';
    const occurrence: Occurrence = {
      entry, keys: new Set([`${origin}:${entry.ref}`]), files: new Set(entry.files),
      refs: new Set([`${entry.source}:${entry.ref}`]), features: new Set(), repros: new Set(),
    };
    if (entry.feature !== undefined) occurrence.features.add(entry.feature);
    if (entry.repro !== undefined) {
      occurrence.keys.add(`repro:${entry.repro}`);
      occurrence.repros.add(entry.repro);
    }
    const occurrences = groups.get(entry.invariant) ?? new Set<Occurrence>();
    const shared = [...occurrences].filter(({ keys }) => [...occurrence.keys].some((key) => keys.has(key)));
    const [target = occurrence, ...absorbed] = shared;
    for (const other of shared.length === 0 ? [] : [...absorbed, occurrence]) {
      for (const field of ['keys', 'files', 'refs', 'features', 'repros'] as const) {
        other[field].forEach((value) => target[field].add(value));
      }
      occurrences.delete(other);
    }
    occurrences.add(target);
    groups.set(entry.invariant, occurrences);
  }
  return [...groups].flatMap(([invariant, occurrences]) => {
    if (occurrences.size < minOccurrences) return [];
    const merged = [...occurrences.values()];
    const unique = (values: readonly (string | undefined)[]) =>
      [...new Set(values.filter((value): value is string => value !== undefined))].sort();
    return [{
      id: invariant, invariant, basis: 'invariant' as const, confidence: 'high' as const, count: merged.length,
      features: unique(merged.flatMap(({ features }) => [...features])),
      repros: unique(merged.flatMap(({ repros }) => [...repros])),
      recommendedLevel: interventionLadder[0] ?? 'architecture',
      interventions: interventionLadder,
      occurrences: merged.map(({ entry, files, features, repros }) => ({
        source: entry.source, ref: entry.ref, summary: entry.summary, files: [...files].sort(), features: [...features].sort(),
        ...(repros.size === 0 ? {} : { repros: [...repros].sort() }),
      })),
      sourceRefs: unique(merged.flatMap(({ refs }) => [...refs])),
      replay: { verdict: 'inconclusive' as const, basis: replayBasis, reason: 'no detector replayed', results: [] },
    }];
  }).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

function detects(detector: ReplayDetector, example: ReplayExample): boolean | undefined {
  if (detector.kind !== example.kind) return undefined;
  if (detector.kind === 'path') {
    return matchesProtectedPath({ pattern: detector.pattern, matchMode: detector.matchMode }, example.text);
  }
  return new RegExp(detector.match).test(example.text);
}

export function replayDetectors(
  detectors: readonly ReplayDetector[], examples: readonly ReplayExample[],
): ReplayEvidence {
  if (detectors.length === 0) return { verdict: 'inconclusive', basis: replayBasis, reason: 'no replayable detector', results: [] };
  const results: ReplayResult[] = [];
  try {
    for (const example of examples) {
      const outcomes = detectors.map((detector) => detects(detector, example)).filter((outcome) => outcome !== undefined);
      if (outcomes.length === 0) continue;
      const matched = outcomes.some(Boolean);
      results.push({
        ...example,
        verdict: example.violating ? (matched ? 'caught' : 'missed') : (matched ? 'false-positive' : 'clean'),
      });
    }
  } catch (error) {
    if (error instanceof SyntaxError) return { verdict: 'inconclusive', basis: replayBasis, reason: 'invalid detector', results: [] };
    throw error;
  }
  const has = (verdict: ReplayExampleVerdict) => results.some((result) => result.verdict === verdict);
  if (has('false-positive')) return { verdict: 'false-positive', basis: replayBasis, results };
  if (has('missed')) return { verdict: 'missed', basis: replayBasis, results };
  if (!has('caught')) return { verdict: 'inconclusive', basis: replayBasis, reason: 'no violating example', results };
  if (!has('clean')) return { verdict: 'inconclusive', basis: replayBasis, reason: 'no correct example', results };
  return { verdict: 'caught', basis: replayBasis, results };
}

export function nearestCorrectPaths(
  violating: readonly string[], tracked: readonly string[],
): readonly string[] {
  const excluded = new Set(violating);
  const candidates = tracked.filter((path) => !excluded.has(path)).sort();
  const nearest = new Set<string>();
  for (const file of violating) {
    let directory = posix.dirname(file);
    for (;;) {
      const prefix = directory === '.' ? '' : `${directory}/`;
      const depth = (candidate: string) => candidate.split('/').length;
      const match = candidates.filter((candidate) => candidate.startsWith(prefix))
        .reduce<string | undefined>((best, candidate) => best === undefined || depth(candidate) < depth(best) ? candidate : best, undefined);
      if (match !== undefined) {
        nearest.add(match);
        break;
      }
      const parent = posix.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  return [...nearest].sort();
}
