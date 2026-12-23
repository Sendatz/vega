import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import type { CachePaths, MistakeClass, PolicyPackManifest, ProseAuditFinding, ResolvedPolicySet } from '../types.js';
import {
  groupByInvariant, nearestCorrectPaths, replayBasis, parseCorrectionTrailers, replayDetectors, sanitizeCorrectionFields, interventionLadder,
  type CauseConfidence, type CauseOccurrence, type CorrectionEvidence, type RecurringCause, type ReplayCoverage,
  type ReplayDetector, type ReplayExample,
} from './correction-evidence.js';
import { discoverRepoConventions } from './extensions.js';
import { execGit, tryDiffTreeSingleCommitFiles, tryListWorktreeFilesFast, tryReadLinearLooseHistory, tryResolveLooseCommit } from './git.js';
import { evaluateBashCommand, evaluateWritePath } from './guard-engine.js';
import { resolveOutcomeDir } from './outcome-trail.js';
import { assertPolicyPackCapabilities, matchesProtectedPath, validatePolicyPack } from './policy-pack.js';

interface MineOptions {
  readonly worktreeRoot: string;
  readonly cachePaths: Pick<CachePaths, 'worktreeDir'>;
  readonly lookbackCommits?: number;
  readonly minOccurrences?: number;
}

export interface EvolveReport {
  readonly repoRoot: string;
  readonly scannedCommits: number;
  readonly scannedTrailEntries: number;
  readonly mistakeClasses: readonly ConfidentMistakeClass[];
  readonly causes: readonly RecurringCause[];
  readonly proseAudit: readonly ProseAuditFinding[];
  readonly generatedAt: string;
}

type MistakeRule = Pick<MistakeClass, 'title' | 'recommendedLevel' | 'suggestedRule'>;

export interface ConfidentMistakeClass extends MistakeClass {
  readonly confidence: CauseConfidence;
}

async function readGitHistory(worktreeRoot: string, lookbackCommits: number) {
  if (!Number.isSafeInteger(lookbackCommits) || lookbackCommits < 0) {
    throw new Error('Lookback commits must be a non-negative integer');
  }
  try {
    const fastHead = await tryResolveLooseCommit(worktreeRoot, 'HEAD');
    if (fastHead === null) return [];
    const head = typeof fastHead === 'string'
      ? fastHead
      : (await execGit(worktreeRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'])).trim();
    const fastHistory = await tryReadLinearLooseHistory(worktreeRoot, head, lookbackCommits);
    if (fastHistory !== undefined) return [...fastHistory];
    const log = await execGit(worktreeRoot, ['log', '-z',
      '--format=%H%x00%s%x00%b%x00%(trailers:only=true,unfold=true)',
      `--max-count=${lookbackCommits}`, head, '--']);
    const fields = log.split('\0');
    const commits: { ref: string; subject: string; body: string; trailers: string }[] = [];
    for (let index = 0; index + 3 < fields.length; index += 4) {
      const [ref, subject, body, trailers] = fields.slice(index, index + 4);
      if (ref !== undefined && subject !== undefined && body !== undefined && trailers !== undefined) {
        commits.push({ ref, subject, body, trailers });
      }
    }
    return commits;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) return [];
    throw error;
  }
}

async function readGitMistakes(worktreeRoot: string, lookbackCommits: number) {
  const commits = await readGitHistory(worktreeRoot, lookbackCommits);
  const evidence: CorrectionEvidence[] = [];
  for (const { ref, subject, body, trailers } of commits) {
    const fields = parseCorrectionTrailers(trailers);
    const source = /^Revert ".+"/i.test(subject) ? 'git-revert'
      : /^(?:fix|bugfix|hotfix)\b/i.test(subject) || fields.invariant !== undefined ? 'git-fix' : undefined;
    if (source === undefined) continue;
    const fastFiles = await tryDiffTreeSingleCommitFiles(worktreeRoot, ref);
    const files = fastFiles !== undefined
      ? [...fastFiles]
      : [...new Set((await execGit(worktreeRoot,
          ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-m', '-z', '--no-renames', ref, '--'])).split('\0').filter(Boolean))].sort();
    evidence.push({ source, ref, summary: body.trim() ? `${subject}\n${body.trim()}` : subject, files, ...fields });
  }
  return { evidence, scannedCommits: commits.length };
}

async function readOptionalText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
    throw error;
  }
}

function parseTrailLine(line: string): unknown {
  if (!line.trim()) return undefined;
  try {
    return JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const trailStatuses = new Set(['planned', 'started', 'succeeded', 'failed', 'skipped', 'rejected', 'gate-fail', 'discarded']);

function repoRelativePath(worktreeRoot: string, file: string): string | undefined {
  const local = isAbsolute(file) ? relative(worktreeRoot, file) : file;
  const path = posix.normalize(local.replaceAll('\\', '/')).replace(/\/$/, '');
  const invalid = !file.trim() || /\p{Cc}/u.test(file) || posix.isAbsolute(path) || /^[A-Za-z]:/.test(path)
    || path === '.' || path === '..' || path.startsWith('../');
  return invalid ? undefined : path;
}

async function readTrailMistakes(worktreeRoot: string, cachePaths: MineOptions['cachePaths']) {
  const text = await readOptionalText(join(resolveOutcomeDir(cachePaths), 'trail.jsonl'));
  const evidence: CorrectionEvidence[] = [];
  let scannedTrailEntries = 0;
  for (const [lineIndex, line] of text.split('\n').entries()) {
    const entry = parseTrailLine(line);
    if (typeof entry !== 'object' || entry === null || !('jobId' in entry) || !('status' in entry)) continue;
    const { jobId, status } = entry;
    if (typeof jobId !== 'string' || !jobId.trim() || typeof status !== 'string' || !trailStatuses.has(status)) continue;
    scannedTrailEntries++;
    if (status !== 'rejected' && status !== 'discarded' && status !== 'gate-fail' && status !== 'failed') continue;
    const summary = 'summary' in entry && typeof entry.summary === 'string' ? entry.summary : '';
    const changedFiles = 'files' in entry && Array.isArray(entry.files) ? entry.files
      : 'changedFiles' in entry && Array.isArray(entry.changedFiles) ? entry.changedFiles : [];
    const files = [...new Set(changedFiles.flatMap((file) =>
      (typeof file === 'string' ? repoRelativePath(worktreeRoot, file) : undefined) ?? []))];
    const timestamp = 'timestamp' in entry && typeof entry.timestamp === 'string' ? entry.timestamp : undefined;
    const ref = 'runId' in entry && typeof entry.runId === 'string' && entry.runId.trim()
      ? `${entry.runId}:${jobId}` : `${jobId}:${timestamp ?? lineIndex}`;
    const fields = sanitizeCorrectionFields({
      invariant: 'invariant' in entry ? entry.invariant : undefined,
      feature: 'feature' in entry ? entry.feature : undefined,
      repro: 'repro' in entry ? entry.repro : undefined,
    });
    evidence.push({ source: status === 'gate-fail' ? 'gate-fail' : 'trail-reject', ref, summary, files, ...fields });
  }
  return { evidence, scannedTrailEntries };
}

const suppressionDirective = /(?:\beslint-disable(?:-next-line|-line)?|@ts-(?:ignore|expect-error|nocheck))(?![\w-])/;
const explicitAny = /\b(?:explicit[- ]any|any (?:type|keyword)|type\s+any)\b|\x60any\x60|:\s*any\b|^\s*any\s*$/i;
const nonNullAssertion = /\bnon[- ]null[- ]assertion\b|\x60!\x60|\(!\)/i;

function typeEscapeRules(summary: string): MistakeRule[] {
  if (!suppressionDirective.test(summary) && !explicitAny.test(summary) && !nonNullAssertion.test(summary)) return [];
  const id = 'evolve/strict-type-policy';
  return [{
    title: 'Prevent suppression directives and TypeScript type escapes',
    recommendedLevel: 'lint-or-check',
    suggestedRule: {
      kind: 'structured-check', id,
      summary: 'Enable strict TypeScript policy checks alongside the built-in suppression audit.',
      snippet: { policyPreset: 'strict' } satisfies Partial<PolicyPackManifest>,
    },
  }];
}

const dangerousCommands = [
  {
    id: 'database-reset', title: 'Block destructive database commands',
    match: String.raw`\b(?:prisma\s+migrate\s+reset|(?:db|database):(?:drop|reset|wipe)|[Dd][Rr][Oo][Pp]\s+(?:[Dd][Aa][Tt][Aa][Bb][Aa][Ss][Ee]|[Tt][Aa][Bb][Ll][Ee]))\b`,
    alternative: 'Use a disposable database and request review for destructive changes.',
  },
  {
    id: 'test-watch', title: 'Block watch mode in test commands',
    match: String.raw`\b(?:vitest|jest|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|node\s+--test)\b[^\r\n;&|]*\s--watch(?:All)?(?=$|[\s;&|"'\x60])`,
    alternative: 'Run the test suite once with watch mode disabled.',
  },
  {
    id: 'infrastructure-mutation', title: 'Block destructive infrastructure commands',
    match: String.raw`\b(?:(?:terraform|tofu)(?:\s+-chdir=\S+)?\s+(?:apply|destroy|import|state|taint)|pulumi\s+destroy|kubectl\s+delete)\b`,
    alternative: 'Use a plan or dry run and request review.',
  },
  {
    id: 'destructive-git', title: 'Block destructive Git commands',
    match: String.raw`\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f[a-zA-Z]*)(?=$|[\s;&|"'\x60])`,
    alternative: 'Inspect the working tree and request review before discarding changes.',
  },
].map((command) => ({ ...command, detector: new RegExp(command.match) }));

function blockedCommandRules(summary: string): MistakeRule[] {
  return dangerousCommands.filter(({ detector }) => detector.test(summary)).map((command) => {
    const id = `evolve/block/${command.id}`;
    const reason = `${command.title} after repeated failures.`;
    const snippet = {
      guard: { blockedCommands: [{
        id, match: command.match, isRegex: true, enforce: 'locked', reason, suggestedCommand: command.alternative,
      }] },
    } satisfies Partial<PolicyPackManifest>;
    return {
      title: command.title, recommendedLevel: 'guard',
      suggestedRule: { kind: 'blocked-command', id, summary: reason, snippet },
    };
  });
}

function protectedPathRules(files: readonly string[]): MistakeRule[] {
  const rules: MistakeRule[] = [];
  for (const file of files) {
    const segments = file.split('/');
    const protectedDirectory = segments.slice(0, -1).findIndex((segment) => /^(?:migrations?|\.?config)$/i.test(segment));
    const configFile = /^(?:\.env(?:\..*)?|.*\.config\.[^.]+|(?:config|settings)\.(?:json|toml|ya?ml))$/i.test(segments.at(-1) ?? '');
    if (protectedDirectory === -1 && !configFile) continue;
    const pattern = protectedDirectory === -1 ? file : segments.slice(0, protectedDirectory + 1).join('/');
    const id = `evolve/protect/${pattern}`;
    const title = `Protect ${pattern}`;
    const reason = `Repeated changes to ${pattern} needed correction.`;
    const snippet = {
      guard: { protectedPaths: [{
        id, pattern, matchMode: protectedDirectory === -1 ? 'exact' : 'prefix', enforce: 'locked',
        reason, suggestedCommand: `Request review before editing ${pattern}.`,
      }] },
    } satisfies Partial<PolicyPackManifest>;
    rules.push({ title, recommendedLevel: 'guard', suggestedRule: { kind: 'protected-path', id, summary: reason, snippet } });
  }
  return rules;
}

function moduleRegressionRules(files: readonly string[]): MistakeRule[] {
  const modules = new Set(files.map((file) => file.includes('/') ? posix.dirname(file) : file));
  return [...modules].map((module) => {
    const id = `evolve/regression/${module}`;
    const title = `Require regression evidence for ${module}`;
    const description = `Require a regression test that reproduces the failure before the fix for changes to ${module}.`;
    const snippet = {
      reviewCriteria: [{ id, title, description, severity: 'blocking' }],
    } satisfies Partial<PolicyPackManifest>;
    return {
      title, recommendedLevel: 'test',
      suggestedRule: { kind: 'review-criterion', id, summary: description, snippet },
    };
  });
}

function mechanicalRules({ summary, files }: CorrectionEvidence): MistakeRule[] {
  return [...typeEscapeRules(summary), ...protectedPathRules(files), ...blockedCommandRules(summary)];
}

function classifyMistake(entry: CorrectionEvidence): MistakeRule[] {
  const mechanical = mechanicalRules(entry);
  if (mechanical.length > 0 || entry.invariant !== undefined) return mechanical;
  return moduleRegressionRules(entry.files);
}

const directoryFallbackPrefix = 'evolve/regression/';

function confidenceOf(id: string): CauseConfidence {
  return id.startsWith(directoryFallbackPrefix) ? 'low' : 'medium';
}

function groupMistakes(evidence: readonly CorrectionEvidence[], minOccurrences: number): readonly ConfidentMistakeClass[] {
  if (!Number.isSafeInteger(minOccurrences) || minOccurrences < 1) {
    throw new Error('Minimum occurrences must be a positive integer');
  }
  const groups = new Map<string, { rule: MistakeRule; occurrences: Map<string, CorrectionEvidence> }>();
  for (const entry of evidence) {
    for (const rule of classifyMistake(entry)) {
      const { id } = rule.suggestedRule;
      const group = groups.get(id) ?? { rule, occurrences: new Map() };
      const origin = entry.source === 'git-revert' || entry.source === 'git-fix' ? 'git' : 'trail';
      group.occurrences.set(`${origin}:${entry.ref}`, entry);
      groups.set(id, group);
    }
  }
  return [...groups].flatMap(([id, { rule, occurrences }]) => occurrences.size < minOccurrences ? [] : [{
    ...rule, id, count: occurrences.size, evidence: [...occurrences.values()], confidence: confidenceOf(rule.suggestedRule.id),
  }]);
}

async function scanMistakes({
  worktreeRoot, cachePaths, lookbackCommits = 100, minOccurrences = 2,
}: MineOptions) {
  const [git, trail] = await Promise.all([readGitMistakes(worktreeRoot, lookbackCommits), readTrailMistakes(worktreeRoot, cachePaths)]);
  const evidence = [...git.evidence, ...trail.evidence];
  return {
    scannedCommits: git.scannedCommits,
    scannedTrailEntries: trail.scannedTrailEntries,
    mistakeClasses: groupMistakes(evidence, minOccurrences),
    evidence,
    minOccurrences,
  };
}

function detectorsFor(rules: readonly MistakeRule[]): ReplayDetector[] {
  return rules.flatMap(({ suggestedRule }) => {
    const { guard } = suggestedRule.snippet as Partial<PolicyPackManifest>;
    return [
      ...(guard?.protectedPaths ?? []).map(({ pattern, matchMode }): ReplayDetector =>
        ({ kind: 'path', pattern, matchMode: matchMode ?? 'auto' })),
      ...(guard?.blockedCommands ?? []).flatMap(({ match, isRegex }): ReplayDetector[] =>
        isRegex === true ? [{ kind: 'command', match }] : []),
    ];
  });
}

async function trackedFiles(worktreeRoot: string): Promise<readonly string[]> {
  const fast = await tryListWorktreeFilesFast(worktreeRoot, 'tracked');
  if (fast !== undefined) return fast;
  try {
    return (await execGit(worktreeRoot, ['ls-files', '-z'])).split('\0').filter(Boolean);
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'number') return [];
    throw error;
  }
}

function replayCoverage(
  occurrences: readonly CauseOccurrence[], detectors: readonly ReplayDetector[], isViolation: (file: string) => boolean,
): ReplayCoverage {
  const replaysSummaries = detectors.some(({ kind }) => kind === 'command');
  const uncovered = occurrences.filter(({ files }) => !replaysSummaries && !files.some(isViolation));
  return {
    totalOccurrences: occurrences.length,
    representedOccurrences: occurrences.length - uncovered.length,
    uncoveredRefs: uncovered.map(({ source, ref }) => `${source}:${ref}`).sort(),
  };
}

async function buildCauses(
  worktreeRoot: string, evidence: readonly CorrectionEvidence[], minOccurrences: number,
): Promise<readonly RecurringCause[]> {
  const tracked = await trackedFiles(worktreeRoot);
  const corrected = new Set(evidence.flatMap(({ files }) => files));
  const structured = groupByInvariant(evidence, minOccurrences).map((cause) => {
    const entries = evidence.filter(({ invariant }) => invariant === cause.invariant);
    const rules = entries.flatMap(mechanicalRules);
    return {
      cause: { ...cause, recommendedLevel: rules[0]?.recommendedLevel ?? cause.recommendedLevel },
      entries, records: entries, rules,
    };
  });
  const unstructured = evidence.filter(({ invariant }) => invariant === undefined);
  const fallback = groupMistakes(unstructured, minOccurrences)
    .map((mistake) => ({
      cause: {
        id: mistake.suggestedRule.id, basis: mistake.confidence === 'low' ? 'directory-fallback' as const : 'mechanical' as const,
        confidence: mistake.confidence, count: mistake.count, features: [], repros: [],
        recommendedLevel: mistake.recommendedLevel, interventions: interventionLadder,
        occurrences: mistake.evidence.map(({ source, ref, summary, files }) => ({ source, ref, summary, files, features: [] })),
        sourceRefs: mistake.evidence.map(({ source, ref }) => `${source}:${ref}`).sort(),
        replay: { verdict: 'inconclusive' as const, basis: replayBasis, results: [] },
      },
      entries: mistake.evidence,
      records: unstructured.filter((entry) =>
        classifyMistake(entry).some(({ suggestedRule }) => suggestedRule.id === mistake.suggestedRule.id)),
      rules: [mistake],
    }));
  return [...structured, ...fallback].map(({ cause, entries, records, rules }) => {
    const touched = new Set(records.flatMap(({ files }) => files));
    const ruleIds = new Set(rules.map(({ suggestedRule }) => suggestedRule.id));
    const isViolation = (file: string) =>
      protectedPathRules([file]).some(({ suggestedRule }) => ruleIds.has(suggestedRule.id));
    const violating = [...touched].filter(isViolation).sort();
    const detectors = detectorsFor(rules);
    const heldOut = tracked.filter((path) => !touched.has(path) && !(corrected.has(path) && isViolation(path)));
    const examples: ReplayExample[] = [
      ...violating.map((text) => ({ kind: 'path' as const, text, violating: true })),
      ...nearestCorrectPaths(violating, heldOut).map((text) => ({ kind: 'path' as const, text, violating: false })),
      ...entries.map(({ summary }) => ({ kind: 'command' as const, text: summary, violating: true })),
    ];
    const coverage = replayCoverage(cause.occurrences, detectors, isViolation);
    const replay = replayDetectors(detectors, examples);
    const partial = replay.verdict === 'caught' && coverage.representedOccurrences < coverage.totalOccurrences;
    return {
      ...cause, coverage,
      replay: partial ? { ...replay, verdict: 'inconclusive' as const, reason: 'uncovered occurrences' } : replay,
    };
  });
}

export async function mineMistakeClasses(options: MineOptions): Promise<readonly MistakeClass[]> {
  return (await scanMistakes(options)).mistakeClasses;
}

function addSuggestedRule(
  manifest: PolicyPackManifest, { kind, id, snippet }: MistakeClass['suggestedRule'],
): PolicyPackManifest {
  assertPolicyPackCapabilities(snippet, `suggested rule ${id}`, []);
  switch (kind) {
    case 'protected-path': {
      const rule = snippet.guard?.protectedPaths?.find((item) => item.id === id);
      if (rule) {
        return { ...manifest, guard: { ...manifest.guard, protectedPaths: [...manifest.guard?.protectedPaths ?? [], rule] } };
      }
      break;
    }
    case 'blocked-command': {
      const rule = snippet.guard?.blockedCommands?.find((item) => item.id === id);
      if (rule) {
        return { ...manifest, guard: { ...manifest.guard, blockedCommands: [...manifest.guard?.blockedCommands ?? [], rule] } };
      }
      break;
    }
    case 'structured-check': {
      const rule = snippet.checks?.find((item) => item.id === id);
      if (rule) return { ...manifest, checks: [...manifest.checks ?? [], rule] };
      if (snippet.policyPreset === 'strict') {
        return manifest.policyPreset === 'strict' ? manifest : { ...manifest, policyPreset: 'strict' };
      }
      break;
    }
    case 'review-criterion': {
      const rule = snippet.reviewCriteria?.find((item) => item.id === id);
      if (rule) return { ...manifest, reviewCriteria: [...manifest.reviewCriteria ?? [], rule] };
      break;
    }
  }
  throw new Error(`Suggested rule ${id} does not contain a matching ${kind} rule`);
}

export function applyEvolvedRulesToPack(
  manifest: PolicyPackManifest, classes: readonly MistakeClass[], selectedIds?: readonly string[],
): { readonly manifest: PolicyPackManifest; readonly addedRuleIds: readonly string[] } {
  let merged = validatePolicyPack(manifest);
  const existingIds = new Set([
    ...[
      ...manifest.guard?.protectedPaths ?? [], ...manifest.guard?.blockedCommands ?? [],
      ...manifest.checks ?? [], ...manifest.reviewCriteria ?? [], ...manifest.workflows ?? [],
      ...manifest.skills ?? [], ...manifest.conventions ?? [],
    ].map(({ id }) => id),
    ...Object.keys(manifest.tests ?? {}),
  ]);
  const selected = selectedIds === undefined ? undefined : new Set(selectedIds);
  if (selected) {
    const known = new Set(classes.flatMap(({ id, suggestedRule }) => [id, suggestedRule.id]));
    const unknownIds = [...selected].filter((id) => !known.has(id));
    if (unknownIds.length) throw new Error(`Unknown evolved rule IDs: ${unknownIds.join(', ')}`);
  }
  const addedRuleIds: string[] = [];
  for (const { id, suggestedRule } of classes) {
    if ((selected && !selected.has(id) && !selected.has(suggestedRule.id)) || existingIds.has(suggestedRule.id)) continue;
    const updated = addSuggestedRule(merged, suggestedRule);
    if (updated === merged) continue;
    merged = updated;
    existingIds.add(suggestedRule.id);
    addedRuleIds.push(suggestedRule.id);
  }
  return { manifest: validatePolicyPack(merged), addedRuleIds };
}

function* unfencedLines(text: string): Iterable<readonly [number, string]> {
  let fence: string | undefined;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const marker = /^\s*(?:>\s*)*(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== undefined) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined;
    } else if (marker?.[1] !== undefined) {
      fence = marker[1];
    } else {
      yield [index + 1, line];
    }
  }
}

function rootPrefixAt(text: string, worktreeRoot: string, start = 0): string {
  return [sep, '/'].map((separator) => worktreeRoot + separator).find((prefix) => text.startsWith(prefix, start)) ?? '';
}

function guardedPath(path: string, policy: ResolvedPolicySet, worktreeRoot: string): string | undefined {
  const rootLength = rootPrefixAt(path, worktreeRoot).length;
  const wildcard = /[*?\[]/.exec(path.slice(rootLength));
  if (wildcard === null) {
    const verdict = evaluateWritePath(path, policy, worktreeRoot);
    return verdict.action === 'block' ? verdict.ruleId : undefined;
  }
  const normalized = path.replaceAll('\\', '/');
  const directory = normalized.slice(0, rootLength + wildcard.index).replace(/[^/]*$/, '');
  return policy.protectedPaths.find((rule) => {
    if (rule.disabled) return false;
    const mode = rule.matchMode ?? 'auto';
    if (mode === 'glob' || (mode === 'auto' && /[*?\[]/.test(rule.pattern))) {
      return matchesProtectedPath({ pattern: rule.pattern, matchMode: 'exact' }, normalized, worktreeRoot);
    }
    return (mode === 'prefix' || mode === 'auto' || mode === 'segment') && directory !== ''
      && matchesProtectedPath(rule, directory.replace(/\/$/, ''), worktreeRoot);
  })?.id;
}

function enforcementForProhibition(line: string, policy: ResolvedPolicySet, worktreeRoot: string): string | undefined {
  const body = /^\s*(?:(?:[-+*]|\d+[.)])\s+)?(?:never|do not|don't|avoid|(?:you\s+)?must not|no)\s+(.+)$/i.exec(line)?.[1]
    ?.trim().replace(/[.!]$/, '');
  if (body === undefined) return undefined;
  const directives = body.replace(/^(?:add|use|insert)\s+/i, '').replaceAll('\x60', '').split(/\s*(?:,|\band\b|\bor\b)\s*/);
  if (directives.every((item) => item !== '' && suppressionDirective.exec(item)?.[0] === item)) return 'svega suppression audit';
  const verb = /^(?:edit|modify|touch|change|write (?:to|in))\s+(?:files?\s+(?:under|in)\s+)?/i.exec(body)?.[0] ?? '';
  const quoted = body.startsWith('\x60', verb.length);
  const rootStart = verb.length + Number(quoted);
  const literalRoot = verb === '' ? '' : rootPrefixAt(body, worktreeRoot, rootStart);
  const prose = literalRoot === '' ? body : body.slice(0, rootStart) + body.slice(rootStart + literalRoot.length);
  if (/\s(?:and|or|if|unless|without|except|when|until|before|after|because|but)\s|[;&|]/i.test(prose)) return undefined;

  if (verb !== '') {
    const grammar = literalRoot !== '' && !quoted ? /^[^\s\x60]*$/ : /^(?:\x60[^\x60]+\x60|[^\s\x60]+)$/;
    if (grammar.test(prose.slice(verb.length))) {
      const target = body.slice(verb.length);
      return guardedPath(quoted ? target.slice(1, -1) : target, policy, worktreeRoot);
    }
  }

  const command = /^(?:run|execute|invoke|use)\s+(\x60[^\x60]+\x60|[^\x60]+)$/i.exec(body)?.[1];
  if (command === undefined) return undefined;
  if (!command.startsWith('\x60') && /\s(?:as an example|in (?:an example|documentation|a comment))\b/i.test(command)) return undefined;
  const verdict = evaluateBashCommand(command.replace(/^\x60|\x60$/g, ''), policy);
  return verdict.action === 'block' ? verdict.ruleId : undefined;
}

const instructionNames = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);

export async function auditRedundantProse({
  worktreeRoot, policy,
}: { readonly worktreeRoot: string; readonly policy: ResolvedPolicySet }): Promise<readonly ProseAuditFinding[]> {
  const root = await realpath(worktreeRoot);
  const files = discoverRepoConventions(root).filter(({ kind, path }) => kind === 'rules' || instructionNames.has(path))
    .map(({ path }) => path).sort();
  const findings: ProseAuditFinding[] = [];
  for (const file of files) {
    const path = await realpath(join(root, file));
    const suffix = relative(root, path);
    if (suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) continue;
    for (const [line, text] of unfencedLines(await readOptionalText(path))) {
      const alreadyEnforcedBy = enforcementForProhibition(text, policy, root);
      if (alreadyEnforcedBy !== undefined) findings.push({ file, line, text, alreadyEnforcedBy });
    }
  }
  return findings;
}

export async function buildEvolveReport({
  policy, now = new Date(), ...options
}: MineOptions & { readonly policy: ResolvedPolicySet; readonly now?: Date }): Promise<EvolveReport> {
  const repoRoot = options.worktreeRoot;
  const generatedAt = now.toISOString();
  const [{ evidence, minOccurrences, ...scan }, proseAudit] = await Promise.all([
    scanMistakes(options), auditRedundantProse({ worktreeRoot: repoRoot, policy }),
  ]);
  const causes = await buildCauses(repoRoot, evidence, minOccurrences);
  return { repoRoot, ...scan, causes, proseAudit, generatedAt };
}

function formatEvolveReport(report: EvolveReport, markdown: boolean): string {
  const clean = (value: string) => {
    const plain = value.replace(/\s+/g, ' ').replace(/\p{Cc}/gu, '').trim();
    return markdown ? plain.replace(/[\\`*_\[\]{}()#+.!|<>&]/g, '\\$&') : plain;
  };
  const section = markdown ? '## ' : '';
  const { repoRoot, scannedCommits, scannedTrailEntries, generatedAt, mistakeClasses, causes, proseAudit } = report;
  const lines = [
    `${markdown ? '# ' : ''}Evolve report`,
    '',
    `Repository ${clean(repoRoot)}`,
    `Generated ${generatedAt}`,
    `Scanned ${scannedCommits} ${scannedCommits === 1 ? 'commit' : 'commits'}, ${scannedTrailEntries} ${scannedTrailEntries === 1 ? 'trail entry' : 'trail entries'}`,
    '', `${section}Mistake classes`, '',
  ];
  if (mistakeClasses.length === 0) lines.push('No recurring mistakes found.', '');
  for (const { id, title, count, recommendedLevel, evidence, suggestedRule } of mistakeClasses) {
    lines.push(`${markdown ? '### ' : ''}${clean(title)}`, '',
      `${clean(id)} (${count}) — ${recommendedLevel}`, clean(suggestedRule.summary), '');
    for (const { source, ref, summary, files } of evidence) {
      const paths = files.length ? ` (${files.map(clean).join(', ')})` : '';
      lines.push(`- ${source} ${clean(ref)}${paths}${summary ? ` — ${clean(summary)}` : ''}`);
    }
    const snippet = JSON.stringify(suggestedRule.snippet, null, 2);
    lines.push('', ...(markdown ? ['```json', snippet, '```'] : [snippet]), '');
  }
  lines.push(`${section}Recurring causes`, '');
  if (causes.length === 0) lines.push('No recurring causes found.', '');
  for (const { id, basis, confidence, count, recommendedLevel, features, repros, sourceRefs, replay } of causes) {
    lines.push(`${markdown ? '### ' : ''}${clean(id)}`, '',
      `${basis} (${count}) — ${confidence} confidence — ${recommendedLevel}`,
      `Replay: ${replay.verdict} [${replay.basis}]${replay.reason === undefined ? '' : ` (${clean(replay.reason)})`}`);
    if (features.length) lines.push(`Features: ${features.map(clean).join(', ')}`);
    if (repros.length) lines.push(`Repro: ${repros.map(clean).join(', ')}`);
    lines.push(`Sources: ${sourceRefs.map(clean).join(', ')}`, '');
  }
  lines.push(`${section}Redundant prose`, '');
  if (proseAudit.length === 0) lines.push('No redundant instruction lines found.');
  for (const { file, line, text, alreadyEnforcedBy } of proseAudit) {
    lines.push(`- ${clean(file)}:${line} — ${clean(text)} [${clean(alreadyEnforcedBy)}]`);
  }
  return lines.join('\n') + '\n';
}

export function formatEvolveReportText(report: EvolveReport): string {
  return formatEvolveReport(report, false);
}

export function formatEvolveReportMarkdown(report: EvolveReport): string {
  return formatEvolveReport(report, true);
}
