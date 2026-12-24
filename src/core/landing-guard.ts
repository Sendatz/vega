import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  GuardVerdict, LandingAction, ResolvedPolicySet, VerdictAuthPolicy, VerdictRecord, WorkItem,
} from '../types.js';
import {
  execGit, resolveLocalGitDirs, tryCheckGitRefFormat, tryIsLooseCommitAncestor, tryResolveLooseCommit,
  tryResolveSymbolicRef,
} from './git.js';
import type { LandingIntent, PullRequestSelector, PushTarget } from './guard-engine.js';
import { evaluateTrunkImpact } from './landing.js';
import { matchesPolicyPattern } from './policy-pack.js';
import {
  checkVerdictValidity, computeDeltaFingerprint, computeGitPatchId, detectGateLoosening, resolveCommit, resolveFirstExistingCommitRef, verdictPrKey,
} from './verdict-ledger.js';
import { formatTaskDisplayId } from './work.js';

export interface ResolvedPullRequest {
  readonly number: number;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headSha?: string;
}

export interface LandingGuardInput {
  readonly intent: LandingIntent;
  readonly repoRoot: string;
  readonly repoSlug?: string;
  readonly rule: NonNullable<ResolvedPolicySet['landing']>;
  readonly ledger: readonly VerdictRecord[];
  readonly workItems: readonly WorkItem[];
  readonly policyHash: string;
  readonly authPolicy?: VerdictAuthPolicy;
  readonly resolvePullRequest: (selector: PullRequestSelector) => Promise<ResolvedPullRequest | undefined>;
  readonly verifyTestBudget?: (target: {
    readonly baseSha: string;
    readonly headSha: string;
    readonly trunkSha: string;
    readonly record: VerdictRecord;
  }) => Promise<{ readonly valid: true; readonly receiptDigest: string } | { readonly valid: false; readonly reason: string }>;
  readonly deadlineMs: number;
}

const DEFAULT_BRANCH_CANDIDATES = ['main', 'master', 'trunk'] as const;

function landingBlock(
  rule: NonNullable<ResolvedPolicySet['landing']>,
  reason: string,
  suggestedCommand: string,
): GuardVerdict {
  return {
    action: 'block',
    reason,
    suggestedCommand,
    ruleId: 'landing/required',
    origin: rule.origin,
    locked: rule.enforce === 'locked',
  };
}

function normalizeRepoSlug(slug: string): string {
  const cleaned = slug
    .trim()
    .replace(/^https?:\/\/[^/]+\//i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length === 3 && parts[1] !== undefined && parts[2] !== undefined) {
    return `${parts[1]}/${parts[2]}`.toLowerCase();
  }
  return cleaned.toLowerCase();
}

function normalizeBranchRef(ref: string): string {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length);
  const remoteMatch = /^refs\/remotes\/[^/]+\/(.+)$/.exec(ref);
  if (remoteMatch?.[1] !== undefined) return remoteMatch[1];
  if (ref.startsWith('origin/')) return ref.slice('origin/'.length);
  return ref;
}

async function refExists(repoRoot: string, ref: string): Promise<boolean> {
  return resolveCommit(repoRoot, ref).then(() => true, () => false);
}

async function currentBranchName(repoRoot: string): Promise<string | undefined> {
  const fast = await tryResolveSymbolicRef(repoRoot, 'HEAD');
  if (fast === null) return undefined;
  if (typeof fast === 'string') {
    return fast.startsWith('refs/heads/') ? fast.slice('refs/heads/'.length) : fast;
  }
  return execGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    .then((out) => out.trim() || undefined, () => undefined);
}

type GitReader = (args: readonly string[]) => Promise<string>;

async function readRemoteHead(
  repoRoot: string,
  headRef: string,
  readUnknown: () => Promise<string>,
): Promise<string> {
  const fast = await tryResolveSymbolicRef(repoRoot, headRef);
  if (fast !== undefined) return fast ?? '';
  return readUnknown().then((out) => out.trim(), () => '');
}

async function readExactLooseRef(repoRoot: string, ref: string): Promise<string | null | undefined> {
  const dirs = await resolveLocalGitDirs(repoRoot);
  if (dirs === undefined) return undefined;
  let path = dirs.commonDir;
  for (const name of ref.split('/')) {
    if (!(await readdir(path)).includes(name)) {
      const store = await readdir(dirs.commonDir);
      const looseOnly = store.includes('refs') && !store.includes('packed-refs') && !store.includes('reftable');
      return looseOnly ? null : undefined;
    }
    path = join(path, name);
  }
  return (await readFile(path, 'utf8')).replace(/\r?\n$/, '');
}

async function inspectExactRef(
  repoRoot: string,
  ref: string,
  readGit: GitReader,
): Promise<'missing' | 'other' | 'commit'> {
  const loose = await readExactLooseRef(repoRoot, ref).catch(() => undefined);
  if (loose === null) return 'missing';
  if (loose !== undefined) {
    if (loose.startsWith('ref: ')) return 'other';
    const commit = await tryResolveLooseCommit(repoRoot, loose);
    if (commit !== undefined) return commit === loose ? 'commit' : 'other';
  }
  const listing = await readGit([
    'for-each-ref', '--format=%(refname)\t%(symref)\t%(objecttype)', '--', ref,
  ]);
  const fields = listing.split('\n').map((line) => line.split('\t')).find(([name]) => name === ref);
  if (fields === undefined) return 'missing';
  return fields[1] === '' && fields[2] === 'commit' ? 'commit' : 'other';
}

export async function resolveTaskBaseBranch(
  repoRoot: string,
  baseRef: string,
  readGit: GitReader = (args) => execGit(repoRoot, args),
): Promise<string> {
  const shorthand = baseRef === 'origin/HEAD';
  const headRef = shorthand ? 'refs/remotes/origin/HEAD' : baseRef;
  const prefix = /^(refs\/remotes\/[^/]+\/)HEAD$/.exec(headRef)?.[1];
  if (prefix === undefined) return normalizeBranchRef(baseRef);
  if (shorthand && (await inspectExactRef(repoRoot, 'refs/heads/origin/HEAD', readGit) !== 'missing'
    || await inspectExactRef(repoRoot, 'refs/tags/origin/HEAD', readGit) !== 'missing')) {
    throw new Error('origin/HEAD is ambiguous with a local branch or tag');
  }
  const target = await readRemoteHead(repoRoot, headRef,
    () => readGit(['symbolic-ref', '--quiet', '--no-recurse', headRef]));
  const named = target.startsWith(prefix) && tryCheckGitRefFormat(target);
  if (!named || await inspectExactRef(repoRoot, target, readGit) !== 'commit') {
    throw new Error(`${baseRef} does not name one existing remote branch`);
  }
  return target.slice(prefix.length);
}

async function resolveDefaultBranch(repoRoot: string): Promise<string | undefined> {
  const headRef = 'refs/remotes/origin/HEAD';
  const sym = await readRemoteHead(repoRoot, headRef,
    () => execGit(repoRoot, ['symbolic-ref', '--quiet', headRef]));
  if (sym.startsWith('refs/remotes/origin/')) {
    return sym.slice('refs/remotes/origin/'.length);
  }
  for (const candidate of DEFAULT_BRANCH_CANDIDATES) {
    if (await refExists(repoRoot, `refs/remotes/origin/${candidate}`)
      || await refExists(repoRoot, `refs/heads/${candidate}`)) {
      return candidate;
    }
  }
  return undefined;
}

async function resolveProtectedPatterns(
  repoRoot: string,
  rule: NonNullable<ResolvedPolicySet['landing']>,
): Promise<readonly string[]> {
  if (rule.branches !== undefined && rule.branches.length > 0) return rule.branches;
  const defaultBranch = await resolveDefaultBranch(repoRoot);
  return defaultBranch === undefined ? DEFAULT_BRANCH_CANDIDATES : [defaultBranch];
}

function matchesProtectedBranch(branch: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesPolicyPattern(pattern, branch));
}

function findWorkItemForBranch(workItems: readonly WorkItem[], branch: string): WorkItem | undefined {
  const open = workItems.find((item) =>
    item.stage !== 'merged' && item.stage !== 'stopped' && item.binding.branch === branch);
  return open ?? workItems.find((item) => item.binding.branch === branch);
}

function findWorkItemForSelector(
  workItems: readonly WorkItem[],
  selector: PullRequestSelector,
  currentBranch: string | undefined,
): WorkItem | undefined {
  if (selector.type === 'number') {
    return workItems.find((item) => item.pr === selector.number);
  }
  if (selector.type === 'branch') {
    return findWorkItemForBranch(workItems, selector.branch);
  }
  return currentBranch === undefined ? undefined : findWorkItemForBranch(workItems, currentBranch);
}

function exceptionLandingBlock(
  rule: NonNullable<ResolvedPolicySet['landing']>,
  prNumber: number,
  workItem: WorkItem | undefined,
): GuardVerdict {
  const cause = `PR #${prNumber} relies on a policy exception that a direct merge cannot re-check at write time.`;
  if (workItem === undefined) {
    return landingBlock(
      rule,
      `${cause} Run svega task status from the original workspace to locate the reviewed task. `
        + 'If it cannot be found, run a fresh check without the exception.',
      'svega task status',
    );
  }
  const task = formatTaskDisplayId(workItem.id);
  const check = `svega task check-merge ${task}`;
  return landingBlock(rule, `${cause} Use ${check}, then svega task merge ${task}.`, check);
}

function findVerdictForPr(
  ledger: readonly VerdictRecord[],
  prNumber: number,
  workItem: WorkItem | undefined,
  patchId: string,
): VerdictRecord | undefined {
  const key = verdictPrKey(String(prNumber));
  const byNumber = ledger.find((record) => verdictPrKey(record.prRef) === key);
  if (byNumber !== undefined) return byNumber;
  if (workItem !== undefined && 'verdict' in workItem) {
    const workKey = verdictPrKey(workItem.verdict.prRef);
    const byWork = ledger.find((record) => record.prRef === workItem.verdict.prRef || verdictPrKey(record.prRef) === workKey);
    if (byWork !== undefined) return byWork;
  }
  const byPatch = ledger.filter((record) => record.patchId === patchId);
  const passing = byPatch.find((record) => record.decision === 'pass' || record.decision === 'pass-notes');
  return passing ?? byPatch[0];
}

function messageForLandingAction(
  action: Exclude<LandingAction, 'merge'>,
  prNumber: number,
  baseBranch: string,
  workItem: WorkItem | undefined,
): { readonly reason: string; readonly suggestedCommand: string } {
  const suggestedLand = workItem === undefined ? `svega pr check-merge --pr ${prNumber}` : `svega task check-merge ${formatTaskDisplayId(workItem.id)}`;
  switch (action) {
    case 'blocked-no-verdict':
      return {
        reason: `PR #${prNumber} has no independent passing review for its current patch.`,
        suggestedCommand: suggestedLand,
      };
    case 'blocked-unverified-loosening':
      return {
        reason: `PR #${prNumber} weakens checks and has no rule-change approval.`,
        suggestedCommand: `svega pr approve-rule-change --pr ${prNumber}`,
      };
    case 'rebase-required':
      return {
        reason: `PR #${prNumber} is behind ${baseBranch}; its verdict must be checked against the rebased result.`,
        suggestedCommand: suggestedLand,
      };
    case 'check-merge-result':
      return {
        reason: `PR #${prNumber} merges cleanly but the result differs from what was verified.`,
        suggestedCommand: suggestedLand,
      };
    case 'hold-third-rebase':
      return {
        reason: `PR #${prNumber} has been rebased three times; an operator must release it.`,
        suggestedCommand: suggestedLand,
      };
  }
}

async function resolveFirstExistingRef(
  repoRoot: string,
  candidates: readonly string[],
): Promise<{ readonly ref: string; readonly sha: string } | undefined> {
  return resolveFirstExistingCommitRef(repoRoot, candidates);
}

async function evaluatePrMerge(
  input: LandingGuardInput,
  intent: Extract<LandingIntent, { readonly kind: 'pr-merge' }>,
): Promise<GuardVerdict> {
  const { repoRoot, repoSlug, rule, ledger, workItems } = input;
  if (intent.repo !== undefined && repoSlug !== undefined
    && normalizeRepoSlug(intent.repo) !== normalizeRepoSlug(repoSlug)) {
    return { action: 'allow' };
  }

  const currentBranch = intent.selector.type === 'current' ? await currentBranchName(repoRoot) : undefined;
  let workItem = findWorkItemForSelector(workItems, intent.selector, currentBranch);
  let pr: ResolvedPullRequest | undefined;
  if (workItem !== undefined && workItem.pr !== undefined) {
    pr = {
      number: workItem.pr,
      headBranch: workItem.binding.branch,
      baseBranch: await resolveTaskBaseBranch(repoRoot, workItem.binding.baseRef),
    };
  } else {
    pr = await input.resolvePullRequest(intent.selector);
  }

  if (pr === undefined) {
    const fallbackCmd = workItem === undefined ? 'svega task status' : `svega task check-merge ${formatTaskDisplayId(workItem.id)}`;
    return landingBlock(rule, 'Could not identify the pull request to check its review.', fallbackCmd);
  }

  workItem ??= workItems.find((item) => item.pr === pr.number) ?? findWorkItemForBranch(workItems, pr.headBranch);
  const suggestedLand = workItem === undefined ? `svega pr check-merge --pr ${pr.number}` : `svega task check-merge ${formatTaskDisplayId(workItem.id)}`;

  const protectedPatterns = await resolveProtectedPatterns(repoRoot, rule);
  if (!matchesProtectedBranch(pr.baseBranch, protectedPatterns)) {
    return { action: 'allow' };
  }

  const localHead = await resolveFirstExistingRef(repoRoot, [
    `refs/heads/${pr.headBranch}`,
    `refs/remotes/origin/${pr.headBranch}`,
  ]);
  if (localHead === undefined || (pr.headSha !== undefined && localHead.sha !== pr.headSha)) {
    return landingBlock(rule, 'The local branch is not the pull request head. Run git fetch, then retry.', suggestedLand);
  }

  const trunk = await resolveFirstExistingRef(repoRoot, [
    `refs/remotes/origin/${pr.baseBranch}`,
    `refs/heads/${pr.baseBranch}`,
  ]);
  if (trunk === undefined) {
    return landingBlock(rule, `Could not resolve base branch ${pr.baseBranch}. Run git fetch, then retry.`, suggestedLand);
  }

  const baseSha = (await execGit(repoRoot, ['merge-base', trunk.sha, localHead.sha])).trim();
  const [patchId, deltaFingerprint, gateLoosening] = await Promise.all([
    computeGitPatchId(repoRoot, baseSha, localHead.sha, { verifiedCommits: true }),
    computeDeltaFingerprint(repoRoot, baseSha, localHead.sha, { verifiedCommits: true }),
    detectGateLoosening(repoRoot, baseSha, localHead.sha, { verifiedCommits: true }),
  ]);

  const verdictRecord = findVerdictForPr(ledger, pr.number, workItem, patchId);
  const impact = await evaluateTrunkImpact({
    worktreeRoot: repoRoot,
    baseRef: baseSha,
    headRef: localHead.ref,
    trunkRef: trunk.ref,
    rebasedCount: workItem?.rebases ?? 0,
    verdictRecord,
    currentHeadSha: localHead.sha,
    currentPatchId: patchId,
    currentBaseSha: baseSha,
    currentDeltaFingerprint: deltaFingerprint,
    currentPolicyHash: input.policyHash,
    ...(input.authPolicy === undefined ? {} : { authPolicy: input.authPolicy }),
    gateLoosening,
  });

  if (impact.action === 'merge') {
    const excepted = verdictRecord?.exception !== undefined
      || (workItem !== undefined && 'gate' in workItem && workItem.gate.exception !== undefined);
    if (excepted) return exceptionLandingBlock(rule, pr.number, workItem);
    if (input.verifyTestBudget !== undefined && verdictRecord !== undefined) {
      const budgetVerdict = await input.verifyTestBudget({
        baseSha,
        headSha: localHead.sha,
        trunkSha: trunk.sha,
        record: verdictRecord,
      });
      if (!budgetVerdict.valid) {
        return landingBlock(
          rule,
          `PR #${pr.number} requires a passing candidate test-budget receipt: ${budgetVerdict.reason}`,
          `svega pr verify-budget --pr ${pr.number}`,
        );
      }
    }
    return { action: 'allow' };
  }
  const { reason, suggestedCommand } = messageForLandingAction(impact.action, pr.number, pr.baseBranch, workItem);
  return landingBlock(rule, reason, suggestedCommand);
}

async function resolvePushRemote(repoRoot: string, explicit?: string): Promise<string> {
  if (explicit !== undefined) return explicit;
  const branch = await currentBranchName(repoRoot);
  if (branch !== undefined) {
    const configured = await execGit(repoRoot, ['config', '--get', `branch.${branch}.remote`])
      .then((out) => out.trim(), () => '');
    if (configured) return configured;
  }
  return 'origin';
}

async function resolvePushTargets(
  repoRoot: string,
  intent: Extract<LandingIntent, { readonly kind: 'push' }>,
  remote: string,
): Promise<readonly PushTarget[]> {
  if (intent.everyBranch) {
    const raw = await execGit(repoRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      .map((branch): PushTarget => ({ source: `refs/heads/${branch}`, destination: branch, delete: false }));
  }
  if (intent.usesUpstream) {
    const branch = await currentBranchName(repoRoot);
    if (branch === undefined) return [];
    const upstream = await execGit(repoRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
      .then((out) => out.trim(), () => '');
    const destination = upstream.startsWith(`${remote}/`) ? upstream.slice(remote.length + 1) : branch;
    return [{ source: 'HEAD', destination, delete: false }];
  }
  const resolved: PushTarget[] = [];
  for (const target of intent.targets) {
    if (!target.delete && target.source !== undefined && !target.source.startsWith('refs/')) {
      const isTagOnly = (await refExists(repoRoot, `refs/tags/${target.source}`))
        && !(await refExists(repoRoot, `refs/heads/${target.source}`));
      if (isTagOnly) continue;
    }
    if (!target.delete && target.destination === 'HEAD') {
      const branch = await currentBranchName(repoRoot);
      if (branch !== undefined) {
        resolved.push({ ...target, destination: branch });
        continue;
      }
    }
    resolved.push(target);
  }
  return resolved;
}

async function isAncestor(repoRoot: string, ancestor: string, descendant: string): Promise<boolean> {
  const [shaA, shaB] = await Promise.all([
    tryResolveLooseCommit(repoRoot, ancestor),
    tryResolveLooseCommit(repoRoot, descendant),
  ]);
  if (typeof shaA === 'string' && typeof shaB === 'string') {
    const fast = await tryIsLooseCommitAncestor(repoRoot, shaA, shaB);
    if (fast !== undefined) return fast;
  }
  return execGit(repoRoot, ['merge-base', '--is-ancestor', ancestor, descendant]).then(() => true, () => false);
}

async function pushSuggestion(
  repoRoot: string,
  source: string | undefined,
  workItems: readonly WorkItem[],
): Promise<string> {
  const rawBranch = source === undefined || source === 'HEAD'
    ? await currentBranchName(repoRoot)
    : normalizeBranchRef(source);
  if (rawBranch !== undefined) {
    const item = findWorkItemForBranch(workItems, rawBranch);
    if (item !== undefined) return `svega task check-merge ${formatTaskDisplayId(item.id)}`;
  }
  return 'svega task status';
}

async function evaluatePush(
  input: LandingGuardInput,
  intent: Extract<LandingIntent, { readonly kind: 'push' }>,
): Promise<GuardVerdict> {
  const { repoRoot, rule, ledger, workItems } = input;
  const remote = await resolvePushRemote(repoRoot, intent.remote);
  const [protectedPatterns, targets] = await Promise.all([
    resolveProtectedPatterns(repoRoot, rule),
    resolvePushTargets(repoRoot, intent, remote),
  ]);

  const matchingTargets = targets.filter((target) => matchesProtectedBranch(target.destination, protectedPatterns));
  if (matchingTargets.length === 0) return { action: 'allow' };

  for (const target of matchingTargets) {
    if (target.delete) {
      return landingBlock(rule, `Deleting ${target.destination} is a protected branch change.`, 'svega task status');
    }
    const sourceRef = target.source ?? 'HEAD';
    const sourceSha = await resolveCommit(repoRoot, sourceRef);
    const remoteRef = `refs/remotes/${remote}/${target.destination}`;
    const remoteSha = await resolveCommit(repoRoot, remoteRef).catch(() => undefined);
    if (remoteSha !== undefined && await isAncestor(repoRoot, sourceSha, remoteSha)) {
      continue;
    }

    let baseSha: string | undefined;
    if (remoteSha !== undefined) {
      baseSha = (await execGit(repoRoot, ['merge-base', remoteSha, sourceSha])).trim();
    } else {
      const defaultBranch = await resolveDefaultBranch(repoRoot);
      const fallbackRef = defaultBranch === undefined
        ? undefined
        : await resolveFirstExistingRef(repoRoot, [`refs/remotes/${remote}/${defaultBranch}`, `refs/heads/${defaultBranch}`]);
      if (fallbackRef !== undefined && fallbackRef.sha !== sourceSha) {
        const candidateBase = (await execGit(repoRoot, ['merge-base', fallbackRef.sha, sourceSha]).catch(() => '')).trim();
        if (candidateBase && candidateBase !== sourceSha) baseSha = candidateBase;
      }
    }

    if (baseSha === undefined) {
      const suggested = await pushSuggestion(repoRoot, target.source, workItems);
      return landingBlock(rule, `Pushing to ${target.destination} lands unverified commits.`, suggested);
    }

    const [patchId, deltaFingerprint, gateLoosening] = await Promise.all([
      computeGitPatchId(repoRoot, baseSha, sourceSha, { verifiedCommits: true }),
      computeDeltaFingerprint(repoRoot, baseSha, sourceSha, { verifiedCommits: true }),
      detectGateLoosening(repoRoot, baseSha, sourceSha, { verifiedCommits: true }),
    ]);

    const candidates = ledger.filter((record) => record.patchId === patchId && record.exception === undefined);
    const matchingRecord = candidates.find((record) => {
      if (record.decision !== 'pass' && record.decision !== 'pass-notes') return false;
      const requireCountersign = gateLoosening.length > 0 || record.gateLoosening.length > 0;
      const validity = checkVerdictValidity({
        record,
        currentHeadSha: sourceSha,
        currentPatchId: patchId,
        currentBaseSha: baseSha,
        currentDeltaFingerprint: deltaFingerprint,
        currentPolicyHash: input.policyHash,
        ...(input.authPolicy === undefined ? {} : { authPolicy: input.authPolicy }),
        requireCountersign,
      });
      return validity.valid;
    });

    if (matchingRecord === undefined) {
      const suggested = await pushSuggestion(repoRoot, target.source, workItems);
      return landingBlock(rule, `Pushing to ${target.destination} lands unverified commits.`, suggested);
    }

    if (input.verifyTestBudget !== undefined) {
      const budgetVerdict = await input.verifyTestBudget({
        baseSha,
        headSha: sourceSha,
        trunkSha: remoteSha ?? baseSha,
        record: matchingRecord,
      });
      if (!budgetVerdict.valid) {
        const suggested = await pushSuggestion(repoRoot, target.source, workItems);
        return landingBlock(
          rule,
          `Pushing to ${target.destination} requires a passing candidate test-budget receipt: ${budgetVerdict.reason}`,
          suggested,
        );
      }
    }
  }

  return { action: 'allow' };
}

async function evaluate(input: LandingGuardInput): Promise<GuardVerdict> {
  if (!input.rule.enabled) return { action: 'allow' };
  if (input.intent.kind === 'pr-merge') return evaluatePrMerge(input, input.intent);
  return evaluatePush(input, input.intent);
}

export async function evaluateLandingGuard(input: LandingGuardInput): Promise<GuardVerdict> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${input.deadlineMs}ms`)), input.deadlineMs);
  });
  try {
    return await Promise.race([evaluate(input), timeout]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return landingBlock(input.rule, `Could not verify review evidence: ${message}.`, 'svega task status');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
