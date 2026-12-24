import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { readJsonIfExists } from '../core/cache.js';
import {
  computeChangedScope, execGit, gitWorktreeRoot, tryDiffTreeSingleCommitFiles, tryReadLinearLooseHistory, tryResolveLooseCommit,
} from '../core/git.js';
import { rankCandidates } from '../core/outcome-trail.js';
import type { StoredCandidate } from '../core/outcome-trail.js';
import { matchesBlockedCommand, matchesPolicyPattern } from '../core/policy-pack.js';
import { runSuppressionAudit } from '../core/suppression-audit.js';
import type { GateFinding, ResolvedPolicySet } from '../types.js';

export type ScoutLens = 'bugs' | 'tickets' | 'tech-debt' | 'impact';
export type ScoutCategory = 'bug' | 'ticket' | 'tech-debt' | 'impact';

export interface ScoutCandidate extends StoredCandidate {
  readonly lens: ScoutLens;
  readonly category: ScoutCategory;
  readonly files: readonly string[];
  readonly evidence: readonly string[];
  readonly risk: 'normal' | 'high';
  readonly requiresHumanApproval: boolean;
  readonly policyRuleIds: readonly string[];
}

export interface ScoutSuggestion {
  readonly id: string;
  readonly title: string;
  readonly prompt?: string;
  readonly files?: readonly string[];
  readonly evidence?: readonly string[];
  readonly command?: string;
  readonly impact?: number;
  readonly effort?: number;
}

interface ScoutContext {
  readonly repoRoot: string;
  readonly businessContext?: string;
}

export interface ScoutOptions {
  readonly repoRoot: string;
  readonly lenses?: readonly ScoutLens[];
  readonly baseRef?: string;
  readonly policy?: ResolvedPolicySet;
  readonly staticFindings?: readonly GateFinding[];
  readonly backlogPath?: string;
  readonly ticketFetcher?: (context: ScoutContext) => Promise<readonly ScoutSuggestion[]>;
  readonly businessContext?: string;
  readonly impactAnalyzer?: (context: ScoutContext & { readonly changedFiles: readonly string[] }) => Promise<readonly ScoutSuggestion[]>;
}

export interface ScoutReport {
  readonly repoRoot: string;
  readonly lenses: readonly ScoutLens[];
  readonly candidates: readonly ScoutCandidate[];
}

const categories: Readonly<Record<ScoutLens, ScoutCategory>> = { bugs: 'bug', tickets: 'ticket', 'tech-debt': 'tech-debt', impact: 'impact' };
const allLenses: readonly ScoutLens[] = ['bugs', 'tickets', 'tech-debt', 'impact'];
const sourceFile = /\.(?:[cm]?[jt]sx?|py|java|kt|go|rs|rb|php|dart|swift|cs|c|cpp|h|sh|vue|svelte|tf)$/i;

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}

function isSuggestion(value: unknown): value is ScoutSuggestion {
  if (typeof value !== 'object' || value === null || !('id' in value) || !('title' in value)) return false;
  return typeof value.id === 'string' && Boolean(value.id.trim()) && typeof value.title === 'string' && Boolean(value.title.trim())
    && (!('prompt' in value) || typeof value.prompt === 'string')
    && (!('command' in value) || typeof value.command === 'string')
    && (!('files' in value) || isStringArray(value.files))
    && (!('evidence' in value) || isStringArray(value.evidence))
    && (!('impact' in value) || (typeof value.impact === 'number' && Number.isFinite(value.impact) && value.impact >= 0))
    && (!('effort' in value) || (typeof value.effort === 'number' && Number.isFinite(value.effort) && value.effort > 0));
}

function parseTickets(raw: unknown): readonly ScoutSuggestion[] {
  const tickets = typeof raw === 'object' && raw !== null && 'tickets' in raw ? raw.tickets : raw;
  if (!Array.isArray(tickets) || !tickets.every(isSuggestion)) throw new Error('Invalid Scout backlog tickets');
  return tickets;
}

function toCandidate(lens: ScoutLens, suggestion: ScoutSuggestion, context: ScoutContext, policy?: ResolvedPolicySet): ScoutCandidate {
  if (!isSuggestion(suggestion)) throw new Error(`Invalid ${lens} suggestion`);
  const { title, prompt = title, impact = 2, effort = 2, evidence = [] } = suggestion;
  const files = (suggestion.files ?? []).map((file) => isAbsolute(file) ? relative(context.repoRoot, file) : file);
  const protectedPaths = (policy?.protectedPaths ?? [])
    .filter((rule) => !rule.disabled && files.some((file) => matchesPolicyPattern(rule.pattern, file)));
  const commandTexts = [suggestion.command ?? '', prompt];
  const blockedCommands = (policy?.blockedCommands ?? [])
    .filter((rule) => !rule.disabled && commandTexts.some((text) => matchesBlockedCommand(rule, text)));
  const policyRuleIds = [...new Set([...protectedPaths, ...blockedCommands].map(({ id }) => id))];
  return {
    id: `${lens}:${suggestion.id}`, title, prompt, impact, effort, lens, category: categories[lens], files, evidence,
    risk: policyRuleIds.length ? 'high' : 'normal', requiresHumanApproval: policyRuleIds.length > 0, policyRuleIds,
  };
}

const maxSourceBytes = 1024 * 1024;
const missingPathCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && 'code' in error && missingPathCodes.has(error.code);
}

async function localSourceFile(repoRoot: string, file: string): Promise<string | undefined> {
  const path = resolve(repoRoot, file);
  const inside = (target: string) => {
    const rel = relative(repoRoot, target);
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  if (!inside(path)) return undefined;
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > maxSourceBytes) return undefined;
    const real = await realpath(path);
    return inside(real) ? real : undefined;
  } catch (error) {
    if (isMissingPath(error)) return undefined;
    throw error;
  }
}

async function readLocalSource(repoRoot: string, file: string): Promise<Buffer | undefined> {
  const path = await localSourceFile(repoRoot, file);
  if (path === undefined) return undefined;
  try {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.size > BigInt(maxSourceBytes)) return undefined;
      const current = await lstat(path, { bigint: true });
      if (current.dev !== opened.dev || current.ino !== opened.ino) return undefined;
      if (await localSourceFile(repoRoot, file) !== path) return undefined;
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isMissingPath(error)) return undefined;
    throw error;
  }
}

async function findBugs(options: ScoutOptions, repoRoot: string): Promise<readonly ScoutSuggestion[]> {
  const base = await computeChangedScope(repoRoot, options.baseRef ?? 'HEAD');
  const tracked = options.baseRef === undefined
    ? (await execGit(repoRoot, ['ls-files', '-z'])).split('\0').filter((file) => sourceFile.test(file)) : [];
  const lines = new Map(base.changedLines);
  for (const file of tracked) lines.set(file, [{ start: 1, end: Number.MAX_SAFE_INTEGER }]);
  for (const file of lines.keys()) {
    if (await localSourceFile(repoRoot, file) === undefined) lines.delete(file);
  }
  const audit = await runSuppressionAudit({ worktreeRoot: repoRoot, scope: { ...base, changedLines: lines } });
  if (audit.error) throw new Error(audit.error);
  const findings = new Map<string, ScoutSuggestion>();
  for (const { tool, ruleId, file, line, message, severity, fixHint } of [...options.staticFindings ?? [], ...audit.findings]) {
    const id = `${tool}:${ruleId}:${file}:${line}`;
    findings.set(id, {
      id, title: message, prompt: `${message} at ${file}:${line}.${fixHint ? ` ${fixHint}` : ''}`,
      files: [file], evidence: [`${tool}/${ruleId} at ${file}:${line}`], impact: severity === 'error' ? 4 : 2,
    });
  }
  return [...findings.values()];
}

async function readRecentChurnFiles(repoRoot: string): Promise<readonly string[]> {
  const fastHead = await tryResolveLooseCommit(repoRoot, 'HEAD');
  if (fastHead === null) return [];
  if (typeof fastHead === 'string') {
    const fastHistory = await tryReadLinearLooseHistory(repoRoot, fastHead, 100);
    if (fastHistory !== undefined) {
      const files: string[] = [];
      let allLoose = true;
      for (const commit of fastHistory) {
        const changed = await tryDiffTreeSingleCommitFiles(repoRoot, commit.ref);
        if (changed === undefined) {
          allLoose = false;
          break;
        }
        files.push(...changed);
      }
      if (allLoose) return files;
    }
  }
  const log = await execGit(repoRoot, ['log', '-100', '--format=', '--name-only', '-z', '--no-renames', '--']);
  return log.split('\0');
}

async function findDebt(repoRoot: string): Promise<readonly ScoutSuggestion[]> {
  const logFiles = await readRecentChurnFiles(repoRoot);
  const churn = new Map<string, number>();
  for (const file of logFiles) {
    if (sourceFile.test(file)) churn.set(file, (churn.get(file) ?? 0) + 1);
  }
  const debt: ScoutSuggestion[] = [];
  for (const [file, count] of churn) {
    const bytes = await readLocalSource(repoRoot, file);
    if (bytes === undefined || bytes.includes(0)) continue;
    const source = bytes.toString('utf8');
    const lines = source.split('\n').length;
    const decisions = [...source.matchAll(/\b(?:if|else|switch|case|catch|for|while)\b/g)].length;
    if (count < 5 && lines < 400 && decisions < 50) continue;
    debt.push({
      id: file, title: `Review maintainability of ${file}`, files: [file],
      evidence: [`${count} commits in recent history`, `${lines} lines`, `${decisions} control-flow keywords`],
      impact: Math.min(5, count), effort: lines >= 400 ? 3 : 2,
    });
  }
  return debt;
}

export async function runScout(options: ScoutOptions): Promise<ScoutReport> {
  const repoRoot = await realpath(await gitWorktreeRoot(options.repoRoot));
  const lenses = [...new Set(options.lenses ?? allLenses)];
  const { businessContext } = options;
  const context: ScoutContext = { repoRoot, ...(businessContext === undefined ? {} : { businessContext }) };
  const groups = await Promise.all(lenses.map(async (lens) => {
    let suggestions: readonly ScoutSuggestion[];
    switch (lens) {
      case 'bugs':
        suggestions = await findBugs(options, repoRoot);
        break;
      case 'tickets':
        suggestions = options.ticketFetcher ? await options.ticketFetcher(context)
          : options.backlogPath === undefined ? [] : parseTickets(await readJsonIfExists(resolve(repoRoot, options.backlogPath)));
        break;
      case 'tech-debt':
        suggestions = await findDebt(repoRoot);
        break;
      case 'impact': {
        if (!options.impactAnalyzer && !businessContext) return [];
        const { changedFiles } = await computeChangedScope(repoRoot, options.baseRef ?? 'HEAD');
        suggestions = options.impactAnalyzer ? await options.impactAnalyzer({ ...context, changedFiles })
          : changedFiles.length && businessContext
            ? [{ id: 'changed-files', title: `Assess changes against ${businessContext}`, files: changedFiles, evidence: [businessContext] }] : [];
        break;
      }
    }
    return suggestions.map((item) => toCandidate(lens, item, context, options.policy));
  }));
  const candidates = groups.flat();
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  if (byId.size !== candidates.length) throw new Error('Duplicate Scout candidate ID');
  return { repoRoot, lenses, candidates: rankCandidates(candidates).map(({ id }) => {
    const candidate = byId.get(id);
    if (!candidate) throw new Error(`Unknown Scout candidate ${id}`);
    return candidate;
  }) };
}

export function formatScoutReportText(report: ScoutReport): string {
  return [`Scout found ${report.candidates.length} candidates`, ...report.candidates.map((candidate) =>
    `- [${candidate.lens}] ${candidate.title}${candidate.requiresHumanApproval ? ` (approval required: ${candidate.policyRuleIds.join(', ')})` : ''}`
  )].join('\n');
}
