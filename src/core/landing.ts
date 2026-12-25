import { execFile } from 'node:child_process';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import type { GateLooseningFinding, TrunkImpactVerdict, VerdictAuthPolicy, VerdictRecord } from '../types.js';
import { execGit, tryFindUniqueLooseMergeBase, tryReadLooseCommitTree } from './git.js';
import { landingAttemptReason, type ClaimLandingAttempt, type LandingAttemptHold } from './landing-attempt.js';
import { checkDiffTestDelta, type DiffFile } from './review-proof.js';
import { evaluateLandingRisk, type LandingRiskVerdict } from './risk-policy.js';
import { rollupRequiredCiRead } from './ci-rollup.js';
import { classifyRequiredCi, type RequiredCheckList, type RequiredCiVerdict } from './required-ci.js';
import { parseRepository, readTargetLandingPolicy, type ReadTargetRequiredCiInput } from './pr-required-ci.js';
import { ambientEnv, withoutReceiptSigningKeys } from './signing-env.js';
import {
  changedPaths, checkVerdictValidity, computeDeltaFingerprint, hasMatchingCountersign, isGateConfigPath, readRevisionFile, resolveCommit,
} from './verdict-ledger.js';

export interface TrunkImpactInput {
  readonly worktreeRoot: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly trunkRef: string;
  readonly rebasedCount: number;
  readonly verdictRecord?: VerdictRecord | undefined;
  readonly currentHeadSha: string;
  readonly currentPatchId: string;
  readonly currentBaseSha?: string;
  readonly currentDeltaFingerprint?: string;
  readonly currentPolicyHash?: string;
  readonly authPolicy?: VerdictAuthPolicy;
  readonly stackMode?: boolean;
  readonly gateLoosening?: readonly GateLooseningFinding[];
}

export interface EvaluatedTrunkImpact extends TrunkImpactVerdict {
  readonly evaluatedRefs?: { readonly head: string; readonly trunk: string; readonly exceptionExpiresAt?: string };
}

const lockfiles = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']);

function moduleStem(path: string): string {
  return basename(path).replace(/(?:\.d)?\.[^.]+$/, '');
}

function referencesModule(source: string, stems: ReadonlySet<string>): boolean {
  if (source.includes('\0')) return false;
  for (const [, reference] of source.matchAll(/['"\x60]([^'"\x60\r\n]+)['"\x60]/g)) {
    if (reference === undefined || /\s/.test(reference)) continue;
    const path = reference.split(/[?#]/, 1)[0] ?? '';
    if (stems.has(basename(path)) || stems.has(moduleStem(path))) return true;
  }
  for (const [, reference] of source.matchAll(/^[\t ]*(?:from|import)\s+([\w.]+)/gm)) {
    if (reference?.split('.').some((name) => stems.has(name))) return true;
  }
  return false;
}

export async function evaluateTrunkImpact(input: TrunkImpactInput): Promise<EvaluatedTrunkImpact> {
  const { worktreeRoot, baseRef, headRef, trunkRef, verdictRecord, currentHeadSha, currentPatchId } = input;
  const noImpact = { overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [], carriedByPatchId: false };
  const requireCountersign = (input.gateLoosening?.length ?? 0) > 0 || (verdictRecord?.gateLoosening.length ?? 0) > 0;
  if (requireCountersign
    && (verdictRecord === undefined || verdictRecord.patchId !== currentPatchId
      || !hasMatchingCountersign(verdictRecord, verdictRecord.countersign))) {
    return {
      ...noImpact, action: 'blocked-unverified-loosening',
      reasons: ['Gate loosening requires a matching countersign for the current patch.'],
    };
  }
  if (verdictRecord === undefined) {
    return { ...noImpact, action: 'blocked-no-verdict', reasons: ['No independent verdict was recorded.'] };
  }

  const exception = verdictRecord.exception === undefined ? undefined
    : { ...verdictRecord.exception.target, expiresAt: verdictRecord.exception.expiresAt };
  const [base, head, trunk] = await Promise.all([
    resolveCommit(worktreeRoot, baseRef), resolveCommit(worktreeRoot, headRef), resolveCommit(worktreeRoot, trunkRef),
  ]);
  if (head !== currentHeadSha) {
    return {
      ...noImpact, action: 'blocked-no-verdict',
      reasons: ['The PR head moved during impact evaluation.'],
    };
  }
  const currentDeltaFingerprint = input.currentDeltaFingerprint ?? (verdictRecord.deltaFingerprint === undefined
    ? undefined : await computeDeltaFingerprint(worktreeRoot, base, head));
  const validity = checkVerdictValidity({
    record: verdictRecord, currentHeadSha, currentPatchId, currentBaseSha: input.currentBaseSha ?? base, requireCountersign,
    ...(currentDeltaFingerprint === undefined ? {} : { currentDeltaFingerprint }),
    ...(input.currentPolicyHash === undefined ? {} : { currentPolicyHash: input.currentPolicyHash }),
    ...(input.authPolicy === undefined ? {} : { authPolicy: input.authPolicy }),
  });
  const impact = { ...noImpact, reasons: [validity.reason], carriedByPatchId: validity.carriedByPatchId };
  if (!validity.valid) return { ...impact, action: 'blocked-no-verdict' };
  if (exception !== undefined) {
    const tree = await tryReadLooseCommitTree(worktreeRoot, head)
      ?? (await execGit(worktreeRoot, ['--no-replace-objects', 'rev-parse', '--verify', `${head}^{tree}`])).trim();
    if (base !== exception.baseSha || head !== exception.headSha || trunk !== base || tree !== exception.treeSha) {
      return {
        ...noImpact, action: 'blocked-no-verdict',
        reasons: ['Policy exception covers only its authorized base, head and tree. A fresh review is required.'],
      };
    }
    impact.reasons.push(`Policy exception expires at ${exception.expiresAt}. Only a fresh manual landing is allowed.`);
  }

  const trunkBase = input.stackMode
    ? await tryFindUniqueLooseMergeBase(worktreeRoot, head, trunk)
      ?? (await execGit(worktreeRoot, ['merge-base', head, trunk])).trim()
    : base;
  const [prChanges, trunkChanges] = await Promise.all([
    changedPaths(worktreeRoot, `${base}..${head}`),
    changedPaths(worktreeRoot, `${trunkBase}..${trunk}`),
  ]);
  const prFiles = new Set(prChanges.flatMap(({ before, after }) => [before, after]).filter((path) => path !== undefined));
  const trunkFiles = new Set(trunkChanges.flatMap(({ before, after }) => [before, after]).filter((path) => path !== undefined));
  const overlappingFiles = [...trunkFiles].filter((path) => prFiles.has(path)).sort();
  const lockfileChangedOnBoth = overlappingFiles.some((path) => lockfiles.has(basename(path)));
  const stems = new Set([...prFiles].flatMap((file) => {
    if (lockfiles.has(basename(file))) return [];
    const stem = moduleStem(file);
    return stem === 'index' && dirname(file) !== '.' ? [stem, basename(dirname(file))] : [stem];
  }));
  const callerFilesChanged: string[] = [];
  for (const { after, afterIsGitlink } of trunkChanges) {
    if (stems.size > 0 && after !== undefined && !afterIsGitlink
      && referencesModule(await readRevisionFile(worktreeRoot, trunk, after), stems)) {
      callerFilesChanged.push(after);
    }
  }
  const changes = { ...impact, overlappingFiles, lockfileChangedOnBoth, callerFilesChanged: callerFilesChanged.sort() };
  const nonLockfileOverlap = overlappingFiles.filter((path) => !lockfiles.has(basename(path)));
  const changedGateConfig = [...trunkFiles].filter(isGateConfigPath).sort();
  if (nonLockfileOverlap.length > 0 || changedGateConfig.length > 0) {
    const reasons = [...impact.reasons];
    if (nonLockfileOverlap.length > 0) reasons.push(`Trunk and PR both changed: ${nonLockfileOverlap.join(', ')}.`);
    if (changedGateConfig.length > 0) reasons.push(`Trunk changed check/CI configuration: ${changedGateConfig.join(', ')}.`);
    if (input.rebasedCount >= 2) {
      return {
        ...changes, action: 'hold-third-rebase',
        reasons: [...reasons, 'Two rebases already attempted. Escalate to Root.'],
      };
    }
    return {
      ...changes, action: 'rebase-required',
      reasons,
    };
  }
  if (lockfileChangedOnBoth || callerFilesChanged.length > 0) {
    const reasons = [...impact.reasons];
    if (lockfileChangedOnBoth) reasons.push('Trunk and PR both changed a lockfile.');
    if (callerFilesChanged.length > 0) reasons.push(`Trunk changed callers: ${callerFilesChanged.join(', ')}.`);
    return { ...changes, action: 'check-merge-result', reasons };
  }
  const expiry = exception === undefined ? {} : { exceptionExpiresAt: exception.expiresAt };
  return { ...changes, action: 'merge', evaluatedRefs: { head, trunk, ...expiry } };
}

export interface LandingDiffFile extends DiffFile {
  readonly previousPath?: string;
}

export interface DiffLandingRiskInput {
  readonly changedFiles: readonly (string | LandingDiffFile)[];
  readonly addedLines: number;
  readonly deletedLines: number;
  readonly protectedPathHits?: readonly string[];
  readonly gateLoosening?: readonly GateLooseningFinding[];
  readonly maxAutoMergeFiles?: number;
  readonly maxAutoMergeLines?: number;
}

export function assessLandingRiskFromDiff(input: DiffLandingRiskInput): LandingRiskVerdict {
  const diffFiles = input.changedFiles.map((entry): LandingDiffFile => (
    typeof entry === 'string' ? { path: entry, status: 'modified' } : entry
  ));
  const testsChanged = checkDiffTestDelta({ changedFiles: diffFiles }).testFiles.length > 0;
  const affectedPaths = [...new Set(diffFiles.flatMap(
    ({ path, previousPath }) => previousPath === undefined ? [path] : [path, previousPath],
  ))];
  const lockfileChanged = affectedPaths.some((path) => lockfiles.has(basename(path)));
  return evaluateLandingRisk({
    changedFiles: affectedPaths,
    addedLines: input.addedLines,
    deletedLines: input.deletedLines,
    testsChanged,
    lockfileChanged,
    protectedPathHits: input.protectedPathHits ?? [],
    gateLoosening: input.gateLoosening ?? [],
    ...(input.maxAutoMergeFiles === undefined ? {} : { maxAutoMergeFiles: input.maxAutoMergeFiles }),
    ...(input.maxAutoMergeLines === undefined ? {} : { maxAutoMergeLines: input.maxAutoMergeLines }),
  });
}

export type LandingExecutor = (
  command: string, args: readonly string[], options: { readonly cwd: string },
) => Promise<{ readonly stdout: string }>;

export interface SafeLandingInput {
  readonly repoRoot: string;
  readonly prNumber: number;
  readonly mode: 'full' | 'stack';
  readonly impact: EvaluatedTrunkImpact;
  readonly executor?: LandingExecutor;
  readonly dryRun?: boolean;
  readonly mergeQueue?: boolean;
  readonly mergeCommit?: boolean;
  readonly riskAutoOnly?: boolean;
  readonly riskVerdict?: LandingRiskVerdict;
  readonly requiredChecks?: RequiredCheckList;
  readonly claimAttempt?: ClaimLandingAttempt;
}

export type CandidateConfirmation = (target: {
  readonly prNumber: number;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly mergeQueue: boolean;
}) => Promise<boolean>;

export type LocalStateCheck = () => Promise<boolean>;

type LandingConfirmation =
  | { readonly kind: 'manual'; readonly budgetCurrent: LocalStateCheck | undefined }
  | { readonly kind: 'reviewed'; readonly confirm: CandidateConfirmation; readonly localStateUnchanged: LocalStateCheck };

const reviewedConfirmationBlockedReason = 'Reviewed landing requires explicit confirmation of the pinned merge target.';
const localStateBlockedReason = 'Automation holds changed or could not be read, or the reviewed candidate no longer matches its confirmation. '
  + 'Check active holds and the review, then try landing again.';

export const mergeCommitBlockedReason = '--merge-commit requires an attended full merge. '
  + 'Remove --auto-merge, --merge-queue, --risk-auto, --stacked and --mode stack.';

const expiredExceptionReason = 'Policy exception is expired or has an invalid expiry. A fresh review is required.';

async function isConfirmed(check: LocalStateCheck): Promise<boolean> {
  try {
    return await check() === true;
  } catch {
    return false;
  }
}

function isUnexpired(expiresAt: string): boolean {
  const time = Date.parse(expiresAt);
  if (!Number.isFinite(time)) return false;
  const canonical = new Date(time).toISOString();
  return (expiresAt === canonical || expiresAt === canonical.replace('.000Z', 'Z')) && Date.now() < time;
}

export type SafeLandingResult = {
  readonly status: 'blocked' | 'verified' | 'unconfirmed' | 'dry-run';
  readonly reason: string;
  readonly blocker?: 'test-budget-receipt' | LandingAttemptHold;
} | {
  readonly status: 'merged';
  readonly reason: string;
  readonly mergedAt: string;
  readonly baseRefName: string;
} | {
  readonly status: 'queued' | 'pending-auto-merge';
  readonly reason: string;
  readonly baseRefName: string;
  readonly headRefOid: string;
};

const execute = promisify(execFile);

const defaultLandingExecutor: LandingExecutor = (command, args, options) =>
  execute(command, [...args], { ...options, env: withoutReceiptSigningKeys(ambientEnv()) });

async function githubJson(root: string, executor: LandingExecutor, args: readonly string[]): Promise<Record<string, unknown>> {
  const { stdout } = await executor('gh', args, { cwd: root });
  const result: unknown = JSON.parse(stdout);
  if (!isGitHubObject(result)) throw new Error('GitHub CLI returned invalid JSON data.');
  return result;
}

function isGitHubObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const activeMergeQueueStates = new Set(['QUEUED', 'AWAITING_CHECKS', 'MERGEABLE', 'LOCKED']);
const mergeQueueQuery = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name)'
  + '{pullRequest(number:$number){state baseRefName headRefOid mergeQueueEntry{state headCommit{oid}}}}}';

async function hasActiveMergeQueueEntry(repoRoot: string, executor: LandingExecutor, {
  nameWithOwner, url, pr, trunk, head,
}: { nameWithOwner: unknown; url: unknown; pr: string; trunk: string; head: string }): Promise<boolean> {
  if (typeof nameWithOwner !== 'string') return false;
  const [owner, name, extra] = nameWithOwner.split('/');
  if (!owner || !name || extra !== undefined) return false;
  const args = ['api', 'graphql', '-f', `query=${mergeQueueQuery}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${pr}`];
  if (typeof url === 'string') args.push('--hostname', new URL(url).host);
  const { data, errors } = await githubJson(repoRoot, executor, args);
  if (Array.isArray(errors) && errors.length > 0) return false;
  if (!isGitHubObject(data) || !isGitHubObject(data.repository) || !isGitHubObject(data.repository.pullRequest)) return false;
  const { state, baseRefName, headRefOid, mergeQueueEntry } = data.repository.pullRequest;
  if (state !== 'OPEN' || baseRefName !== trunk || headRefOid !== head || !isGitHubObject(mergeQueueEntry)) return false;
  const { state: queueState, headCommit } = mergeQueueEntry;
  return typeof queueState === 'string' && activeMergeQueueStates.has(queueState)
    && isGitHubObject(headCommit) && headCommit.oid === head;
}

const queueAbsenceQuery = 'query($owner:String!,$name:String!,$branch:String!,$qualified:String!)'
  + '{repository(owner:$owner,name:$name){nameWithOwner ref(qualifiedName:$qualified){name target{oid}} mergeQueue(branch:$branch){id}}}';

type QueueAnswer = 'absent' | 'required' | 'unknown';

async function readRepositoryQueue(repoRoot: string, executor: LandingExecutor, {
  nameWithOwner, url, branch, trunkSha,
}: { nameWithOwner: unknown; url: unknown; branch: string; trunkSha: string }): Promise<QueueAnswer> {
  const identity = parseRepository({ nameWithOwner, url });
  if (identity === undefined) return 'unknown';
  const [owner, name] = identity.nameWithOwner.split('/');
  const args = [
    'api', 'graphql', '-f', `query=${queueAbsenceQuery}`, '-f', `owner=${owner}`, '-f', `name=${name}`,
    '-f', `branch=${branch}`, '-f', `qualified=refs/heads/${branch}`,
  ];
  if (identity.host !== undefined) args.push('--hostname', identity.host);
  const { data, errors } = await githubJson(repoRoot, executor, args);
  if (errors !== undefined && !(Array.isArray(errors) && errors.length === 0)) return 'unknown';
  if (!isGitHubObject(data) || !isGitHubObject(data.repository)) return 'unknown';
  const { nameWithOwner: answeredName, ref, mergeQueue } = data.repository;
  if (answeredName !== identity.nameWithOwner || !isGitHubObject(ref) || ref.name !== branch
    || !isGitHubObject(ref.target) || ref.target.oid !== trunkSha) return 'unknown';
  if (mergeQueue === null) return 'absent';
  return isGitHubObject(mergeQueue) && typeof mergeQueue.id === 'string' && mergeQueue.id.trim() !== '' ? 'required' : 'unknown';
}

function requiredCiBlock(ci: RequiredCiVerdict, headSha: string): string | undefined {
  if (ci.status === 'passed' || ci.status === 'none-required') return undefined;
  return `Required CI for ${headSha} is ${ci.status}. Read CI again before landing.`;
}

function suppliedCiBlock(requiredChecks: RequiredCheckList | undefined, rollup: unknown, headSha: string): string | undefined {
  if (requiredChecks === undefined) return undefined;
  return requiredCiBlock(classifyRequiredCi(requiredChecks, rollupRequiredCiRead(rollup, headSha), headSha), headSha);
}

function queueCause(branch: string, queue: QueueAnswer, unknownCause = `merge queue rules for ${branch} are unknown`): string | undefined {
  if (queue === 'absent') return undefined;
  return queue === 'required' ? `${branch} requires a merge queue` : unknownCause;
}

async function confirmedQueueCause(target: ReadTargetRequiredCiInput, rules: QueueAnswer): Promise<string | undefined> {
  const { repoRoot, executor, branch } = target;
  if (rules !== 'absent') return queueCause(branch, rules);
  const answer = await readRepositoryQueue(repoRoot, executor, target).catch((): QueueAnswer => 'unknown');
  return queueCause(branch, answer, `GitHub did not confirm that ${branch} has no merge queue`);
}

function reviewedDirectBlock(cause: string | undefined): string | undefined {
  return cause === undefined ? undefined : `Reviewed landing cannot merge directly because ${cause}.`;
}

function reviewedQueuedBlock(branch: string, before: QueueAnswer, live: QueueAnswer): string | undefined {
  if (before !== 'required' || live === 'required') return undefined;
  return `The merge queue required for ${branch} is no longer proven. Evaluate the landing again.`;
}

const repositoryView = ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'];

async function confirmedRepositoryBlock({
  repoRoot, executor, nameWithOwner, url, branch, trunkSha,
}: ReadTargetRequiredCiInput): Promise<string | undefined> {
  const current = await githubJson(repoRoot, executor, repositoryView).catch(() => undefined);
  if (current === undefined) return 'The repository could not be read after confirmation. Try landing again.';
  const { defaultBranchRef: ref } = current;
  const sameBranch = isGitHubObject(ref) && ref.name === branch
    && (!Object.hasOwn(ref, 'target') || (isGitHubObject(ref.target) && ref.target.oid === trunkSha));
  if (sameBranch && current.nameWithOwner === nameWithOwner && current.url === url) return undefined;
  return 'The repository, its default branch or that branch\'s commit changed during confirmation. Evaluate the landing again.';
}

async function confirmedTargetBlock(target: ReadTargetRequiredCiInput, pr: string, prFields: string,
  requiredChecks: RequiredCheckList | undefined, readQueueBlock: (live: QueueAnswer) => Promise<string | undefined>): Promise<string | undefined> {
  const { repoRoot, executor, branch, headSha } = target;
  const { ci, queue } = await readTargetLandingPolicy(target);
  const liveBlock = requiredCiBlock(ci, headSha);
  if (liveBlock !== undefined) return 'reason' in ci ? `${liveBlock} ${ci.reason}` : liveBlock;
  const repositoryBlock = await confirmedRepositoryBlock(target);
  if (repositoryBlock !== undefined) return repositoryBlock;
  const queueBlock = await readQueueBlock(queue);
  const current = await githubJson(repoRoot, executor, ['pr', 'view', pr, '--json', prFields]).catch(() => undefined);
  if (current === undefined) return `PR #${pr} could not be read after confirmation. Try landing again.`;
  const { state, mergedAt, baseRefName, headRefOid, statusCheckRollup } = current;
  if (state !== 'OPEN' || (mergedAt !== undefined && mergedAt !== null) || baseRefName !== branch || headRefOid !== headSha) {
    return `PR #${pr} changed during confirmation. Evaluate trunk impact again.`;
  }
  return suppliedCiBlock(requiredChecks, statusCheckRollup, headSha) ?? queueBlock;
}

export async function executeSafeLanding(input: SafeLandingInput, budgetCurrent?: LocalStateCheck): Promise<SafeLandingResult> {
  return executeLanding(input, { kind: 'manual', budgetCurrent });
}

export async function executeReviewedLanding(input: SafeLandingInput, confirm: CandidateConfirmation,
  localStateUnchanged: LocalStateCheck = async () => true): Promise<SafeLandingResult> {
  if (typeof confirm !== 'function') return { status: 'blocked', reason: reviewedConfirmationBlockedReason };
  return executeLanding(input, { kind: 'reviewed', confirm, localStateUnchanged });
}

async function executeLanding({
  repoRoot, prNumber, mode, impact, executor = defaultLandingExecutor, dryRun = false, mergeQueue = false,
  mergeCommit = false, riskAutoOnly = false, riskVerdict, requiredChecks, claimAttempt,
}: SafeLandingInput, approval: LandingConfirmation): Promise<SafeLandingResult> {
  if (mergeCommit && (mode === 'stack' || mergeQueue || riskAutoOnly || approval.kind === 'reviewed')) {
    return { status: 'blocked', reason: mergeCommitBlockedReason };
  }
  if (impact.action === 'blocked-no-verdict' || impact.action === 'blocked-unverified-loosening') {
    return { status: 'blocked', reason: impact.reasons.join(' ') };
  }
  if (mode === 'stack') {
    return { status: 'verified', reason: `PR #${prNumber} is verified and ready for stack handoff.` };
  }
  if (impact.action !== 'merge') {
    return { status: 'blocked', reason: `Landing requires merge impact. Current action: ${impact.action}.` };
  }
  if (riskAutoOnly === true) {
    if (riskVerdict === undefined) {
      return { status: 'blocked', reason: 'Risk-tiered auto-merge requires a LandingRiskVerdict.' };
    }
    if (riskVerdict.decision !== 'auto-merge') {
      return {
        status: 'blocked',
        reason: `Risk policy (${riskVerdict.tier}/${riskVerdict.decision}) blocked auto-merge: ${riskVerdict.reasons.join('; ')}`,
      };
    }
  }
  const evaluatedRefs = impact.evaluatedRefs;
  if (evaluatedRefs === undefined) {
    return { status: 'blocked', reason: 'Full landing requires evaluated head and trunk commit SHAs.' };
  }
  const { head: evaluatedHead, trunk: evaluatedTrunk, exceptionExpiresAt } = evaluatedRefs;
  if (!isCommitSha(evaluatedHead) || !isCommitSha(evaluatedTrunk)) {
    return { status: 'blocked', reason: 'Full landing requires evaluated head and trunk commit SHAs.' };
  }
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return { status: 'blocked', reason: 'A positive PR number is required.' };
  if (exceptionExpiresAt !== undefined) {
    if (riskAutoOnly || mergeQueue || approval.kind === 'reviewed') {
      return { status: 'blocked', reason: 'Policy exception allows only a fresh manual landing, not automatic, queued or reviewed landing.' };
    }
    if (!isUnexpired(exceptionExpiresAt)) return { status: 'blocked', reason: expiredExceptionReason };
  }
  if (dryRun) {
    const attended = mergeCommit ? 'create a merge commit for' : 'squash merge';
    const action = mergeQueue ? 'request an automatic squash merge for' : attended;
    return { status: 'dry-run', reason: `Would ${action} PR #${prNumber} and verify GitHub's response.` };
  }

  const pr = String(prNumber);
  const viewFields = 'state,mergedAt,baseRefName,headRefOid,mergeCommit' + (mergeQueue ? ',autoMergeRequest' : '');
  try {
    const { defaultBranchRef, nameWithOwner, url } = await githubJson(repoRoot, executor, repositoryView);
    if (!isGitHubObject(defaultBranchRef) || typeof defaultBranchRef.name !== 'string' || !defaultBranchRef.name.trim()) {
      return { status: 'blocked', reason: 'GitHub did not identify the repository default branch.' };
    }
    const hasTarget = Object.hasOwn(defaultBranchRef, 'target');
    if (hasTarget && (!isGitHubObject(defaultBranchRef.target) || !isCommitSha(defaultBranchRef.target.oid))) {
      return { status: 'blocked', reason: 'GitHub did not identify the default branch commit.' };
    }
    const trunk = defaultBranchRef.name;
    const preflightFields = 'state,mergedAt,baseRefName,headRefOid,baseRefOid'
      + (requiredChecks === undefined ? '' : ',statusCheckRollup');
    const before = await githubJson(repoRoot, executor, ['pr', 'view', pr, '--json', preflightFields]);
    if (before.baseRefName !== trunk) return { status: 'blocked', reason: `PR #${pr} must target ${trunk}.` };
    if (before.headRefOid !== evaluatedHead) return { status: 'blocked', reason: 'PR head changed. Evaluate trunk impact again.' };
    const targetOid = isGitHubObject(defaultBranchRef.target) ? defaultBranchRef.target.oid : undefined;
    let liveTrunk = typeof targetOid === 'string' ? targetOid : before.baseRefOid;
    if (typeof targetOid !== 'string' && typeof nameWithOwner === 'string') {
      const branch = trunk.split('/').map(encodeURIComponent).join('/');
      const args = ['api', `repos/${nameWithOwner}/git/ref/heads/${branch}`];
      if (typeof url === 'string') args.push('--hostname', new URL(url).host);
      const { object } = await githubJson(repoRoot, executor, args);
      liveTrunk = isGitHubObject(object) ? object.sha : undefined;
      if (!isCommitSha(liveTrunk)) return { status: 'blocked', reason: 'GitHub did not identify the live trunk commit.' };
    }
    if (liveTrunk !== evaluatedTrunk) {
      return { status: 'blocked', reason: 'Trunk advanced since impact evaluation. Evaluate trunk impact again.' };
    }
    if (before.state !== 'OPEN') return { status: 'blocked', reason: `PR #${pr} must be open for landing.` };
    if (before.mergedAt !== undefined && before.mergedAt !== null) {
      return { status: 'blocked', reason: `PR #${pr} must be open for landing.` };
    }
    const suppliedBlock = suppliedCiBlock(requiredChecks, before.statusCheckRollup, evaluatedHead);
    if (suppliedBlock !== undefined) return { status: 'blocked', reason: suppliedBlock };
    const target = { repoRoot, nameWithOwner, url, branch: trunk, headSha: evaluatedHead, trunkSha: evaluatedTrunk, executor };
    const { ci: liveCi, queue } = await readTargetLandingPolicy(target);
    const liveBlock = requiredCiBlock(liveCi, evaluatedHead);
    if (liveBlock !== undefined) return { status: 'blocked', reason: liveBlock };
    if (exceptionExpiresAt !== undefined || mergeCommit) {
      const cause = await confirmedQueueCause(target, queue);
      if (cause !== undefined) {
        if (exceptionExpiresAt === undefined) {
          return { status: 'blocked', reason: `--merge-commit allows only a direct merge, but ${cause}. A merge queue chooses its own merge method.` };
        }
        return { status: 'blocked', reason: `Policy exception allows only a direct manual landing, but ${cause}. Fix the finding, then run fresh checks and review without the exception.` };
      }
    }
    if (approval.kind === 'reviewed') {
      const initialQueueBlock = mergeQueue ? undefined : reviewedDirectBlock(queueCause(trunk, queue));
      if (initialQueueBlock !== undefined) return { status: 'blocked', reason: initialQueueBlock };
      const confirm = approval.confirm;
      let approved: unknown;
      try {
        approved = await confirm({ prNumber, headSha: evaluatedHead, trunkSha: evaluatedTrunk, mergeQueue });
      } catch {
        return { status: 'blocked', reason: reviewedConfirmationBlockedReason };
      }
      if (approved !== true) return { status: 'blocked', reason: reviewedConfirmationBlockedReason };
      const changed = await confirmedTargetBlock(target, pr, preflightFields, requiredChecks, async (live) =>
        mergeQueue ? reviewedQueuedBlock(trunk, queue, live) : reviewedDirectBlock(await confirmedQueueCause(target, live)));
      if (changed !== undefined) return { status: 'blocked', reason: changed };
      const unchanged = await approval.localStateUnchanged().catch(() => false);
      if (unchanged !== true) return { status: 'blocked', reason: localStateBlockedReason };
    }
    const budgetInvalid = approval.kind === 'manual' && approval.budgetCurrent !== undefined
      && !await isConfirmed(approval.budgetCurrent);
    if (exceptionExpiresAt !== undefined && !isUnexpired(exceptionExpiresAt)) {
      return { status: 'blocked', reason: expiredExceptionReason };
    }
    if (budgetInvalid) {
      return {
        status: 'blocked',
        blocker: 'test-budget-receipt',
        reason: 'The candidate test-budget receipt is no longer valid or could not be read after required CI. '
          + `From the reviewed worktree, run svega pr verify-budget --pr ${prNumber} --head ${evaluatedHead} --trunk ${evaluatedTrunk}, `
          + 'then check the merge again.',
      };
    }
    const merge = ['pr', 'merge', pr, mergeCommit ? '--merge' : '--squash', ...(mergeQueue ? ['--auto'] : []), '--match-head-commit', evaluatedHead];
    const hold = claimAttempt?.({ prNumber, headSha: evaluatedHead });
    if (hold !== undefined) return { status: 'blocked', blocker: hold, reason: landingAttemptReason(hold, prNumber) };
    await executor('gh', merge, { cwd: repoRoot });
    const { state, mergedAt, baseRefName, headRefOid, mergeCommit: landed, autoMergeRequest } = await githubJson(
      repoRoot, executor, ['pr', 'view', pr, '--json', viewFields],
    );
    if (state === 'MERGED' && baseRefName === trunk && headRefOid === evaluatedHead
      && isMergeTimestamp(mergedAt) && isGitHubObject(landed) && isCommitSha(landed.oid)) {
      return { status: 'merged', reason: `GitHub confirmed that PR #${pr} merged into ${trunk}.`, mergedAt, baseRefName };
    }
    if (mergeQueue && state === 'OPEN' && baseRefName === trunk && headRefOid === evaluatedHead) {
      const queued = await hasActiveMergeQueueEntry(repoRoot, executor, {
        nameWithOwner, url, pr, trunk, head: evaluatedHead,
      }).catch(() => false);
      if (queued) {
        return { status: 'queued', reason: `PR #${pr} is queued for merge into ${trunk}.`, baseRefName, headRefOid };
      }
      if (isGitHubObject(autoMergeRequest)) {
        return {
          status: 'pending-auto-merge',
          reason: `PR #${pr} has auto-merge enabled for ${trunk} and is awaiting queue admission or checks.`,
          baseRefName,
          headRefOid,
        };
      }
    }
    const confirmation = mergeQueue ? 'queued or merged' : 'merged';
    return { status: 'unconfirmed', reason: `GitHub has yet to confirm that PR #${pr} ${confirmation} into ${trunk}.` };
  } catch (error) {
    return { status: 'unconfirmed', reason: error instanceof Error ? error.message : String(error) };
  }
}

function isCommitSha(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
}

function isMergeTimestamp(value: unknown): value is string {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value));
}

export function formatLandingReportText(impact: TrunkImpactVerdict, result?: SafeLandingResult): string {
  const lines = [`Trunk impact: ${impact.action}`, ...impact.reasons.map((reason) => `- ${reason}`)];
  if (impact.carriedByPatchId) lines.push('Verdict carried by stable patch ID.');
  if (impact.overlappingFiles.length > 0) lines.push(`Overlapping files: ${impact.overlappingFiles.join(', ')}`);
  if (impact.lockfileChangedOnBoth) lines.push('Lockfile changes on both sides.');
  if (impact.callerFilesChanged.length > 0) lines.push(`Changed callers: ${impact.callerFilesChanged.join(', ')}`);
  if (result !== undefined) lines.push(`Landing ${result.status}. ${result.reason}`);
  if (result?.status === 'merged') lines.push(`Merged at ${result.mergedAt}`);
  if (result?.status === 'queued') lines.push(`Queued head ${result.headRefOid}`);
  if (result?.status === 'pending-auto-merge') lines.push(`Auto-merge head ${result.headRefOid}`);
  return lines.join('\n');
}
