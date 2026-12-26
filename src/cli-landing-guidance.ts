import type { LandingBudget } from './cli-landing-budget.js';
import type { SafeLandingResult } from './core/landing.js';
import type { LandingRiskVerdict } from './core/risk-policy.js';

interface LandingRequest {
  readonly flag: (name: string) => boolean;
  readonly value: (name: string) => string | undefined;
  readonly homeOverride?: string;
}

interface LandingRecoveryInput {
  readonly prNumber: number;
  readonly target: string;
  readonly trunkSha: string;
  readonly mode: 'full' | 'stack';
  readonly risk: LandingRiskVerdict | undefined;
}

interface BudgetRecoveryInput {
  readonly budget: LandingBudget | undefined;
  readonly result: SafeLandingResult | undefined;
  readonly mode: 'full' | 'stack';
  readonly prNumber: number;
  readonly reviewRef: string;
  readonly target: readonly string[];
  readonly cwd: string;
  readonly patch: { readonly baseSha: string; readonly headSha: string };
  readonly trunkSha: string;
}

interface TaskReviewBudgetInput {
  readonly budget: LandingBudget | undefined;
  readonly mode: 'full' | 'stack';
  readonly otherBlocker: boolean;
  readonly prNumber: number;
  readonly taskId: string;
  readonly displayId: string;
  readonly reviewRef: string;
  readonly patch: { readonly baseSha: string; readonly headSha: string };
  readonly trunkSha: string;
}

export interface BudgetRecovery {
  readonly budgetRecovery: { readonly cwd: string; readonly verify: readonly string[]; readonly check: readonly string[] };
  readonly next: string;
}

const unattendedModes = ['risk-auto', 'auto-merge', 'merge-queue'] as const;
const landingModes = ['merge-commit', ...unattendedModes] as const;

export function isCommandSafeRef(ref: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_./@-]*$/.test(ref);
}

function modeOptions(request: LandingRequest): string {
  return landingModes.filter((name) => request.flag(name)).map((name) => ` --${name}`).join('');
}

function trunkOption(request: LandingRequest, trunkSha: string): string {
  const trunk = request.value('trunk');
  return trunk === undefined ? '' : ` --trunk ${isCommandSafeRef(trunk) ? trunk : trunkSha}`;
}

function hasUnsafeTrunk(request: LandingRequest): boolean {
  const trunk = request.value('trunk');
  return trunk !== undefined && !isCommandSafeRef(trunk);
}

export function landingCheckCommand(request: LandingRequest, target: string, trunkSha: string): string {
  return `svega ${target}${modeOptions(request)}${trunkOption(request, trunkSha)}`;
}

export function unresolvedCheckCommand(request: LandingRequest, target: string): string | undefined {
  return hasUnsafeTrunk(request) ? undefined : landingCheckCommand(request, target, '');
}

export function landingMergeCommand(request: LandingRequest, taskId: string, trunkSha: string): string {
  return landingCheckCommand(request, `task ${hasUnsafeTrunk(request) ? 'check-merge' : 'merge'} ${taskId}`, trunkSha);
}

export function stackedPreviewAdvice(request: LandingRequest, target: string): string {
  const command = unresolvedCheckCommand(request, `${target} --stacked`);
  return command === undefined ? 'Preview a dependent PR with a check that uses --stacked.'
    : `Preview a dependent PR with: ${command}`;
}

export function landingBudgetRecovery(request: LandingRequest, {
  budget, result, mode, prNumber, reviewRef, target, cwd, patch, trunkSha,
}: BudgetRecoveryInput): BudgetRecovery | undefined {
  const receiptOnly = budget?.kind === 'blocked' ? budget.receiptOnly
    : result?.status === 'blocked' && result.blocker === 'test-budget-receipt';
  if (!receiptOnly || mode !== 'full' || unattendedModes.some((name) => request.flag(name))) return undefined;
  if (!(prNumber > 0) || reviewRef.replace(/^#/, '') !== String(prNumber)) return undefined;
  const trunk = request.value('trunk');
  const trunkRef = trunk !== undefined && isCommandSafeRef(trunk) ? trunk : trunkSha;
  const verify = [
    'pr', 'verify-budget', '--pr', String(prNumber), '--base', patch.baseSha, '--head', patch.headSha, '--trunk', trunkRef,
  ];
  const isPr = target[0] === 'pr';
  const check = [
    ...target,
    ...(isPr && request.value('base') !== undefined ? ['--base', patch.baseSha] : []),
    ...(isPr && request.value('head') !== undefined ? ['--head', patch.headSha] : []),
    ...(request.flag('merge-commit') ? ['--merge-commit'] : []), ...(trunk === undefined ? [] : ['--trunk', trunkRef]),
  ];
  const home = request.homeOverride === undefined ? [] : ['--home', request.homeOverride];
  const homeAdvice = home.length === 0 ? ''
    : ', adding --home with this run\'s absolute home directory to both commands';
  return {
    budgetRecovery: { cwd, verify: [...verify, ...home], check: [...check, ...home] },
    next: `From the reviewed worktree, run svega ${verify.join(' ')}, then run svega ${check.join(' ')}${homeAdvice}`,
  };
}

export function taskReviewBudgetNext(request: LandingRequest, {
  budget, mode, otherBlocker, prNumber, taskId, displayId, reviewRef, patch, trunkSha,
}: TaskReviewBudgetInput): string | undefined {
  if (budget?.kind !== 'blocked' || !budget.receiptOnly || otherBlocker) return undefined;
  if (mode !== 'full' || unattendedModes.some((name) => request.flag(name))) return undefined;
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0 || reviewRef !== `work:${taskId}`) return undefined;
  const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
  if (!fullSha.test(patch.baseSha) || !fullSha.test(patch.headSha)) return undefined;
  const repeat = isCommandSafeRef(displayId)
    ? `run ${landingCheckCommand(request, `task check-merge ${displayId}`, trunkSha)}` : 'repeat this task merge check';
  const homeAdvice = request.homeOverride === undefined ? ''
    : ', adding --home with this run\'s absolute home directory to every svega command';
  return `From the reviewed checkout, run svega pr check-review --pr ${prNumber} --base ${patch.baseSha} --head ${patch.headSha}, `
    + 'and confirm that the PR review covers this exact change with the same owner and the same verifier as the task review '
    + '(svega pr list-reviews --json shows both). '
    + `If PR #${prNumber} has no review, ask that same verifier to record the verified result for the PR. `
    + 'If anything differs, resolve the difference before continuing. '
    + `Next, obtain a current test-budget check for PR #${prNumber}, then ${repeat}${homeAdvice}`;
}

export function landingResultForDisplay(
  request: LandingRequest, result: SafeLandingResult, recovery: BudgetRecovery | undefined,
): SafeLandingResult {
  if (request.homeOverride === undefined || recovery === undefined) return result;
  if (result.status !== 'blocked' || result.blocker !== 'test-budget-receipt') return result;
  return { ...result, reason: 'The candidate test-budget receipt is no longer valid or could not be read after required CI.' };
}

export function landingRecovery(request: LandingRequest, { prNumber, target, trunkSha, mode, risk }: LandingRecoveryInput): string {
  const check = landingCheckCommand(request, target, trunkSha);
  if (mode === 'stack') return `Merge the parent PR and check again in full mode with: ${check}`;
  if (risk?.decision !== 'auto-merge' || risk.tier !== 'low') return 'Request human review of this change before merging.';
  const queue = request.flag('auto-merge') || request.flag('merge-queue');
  const group = queue ? ', SVEGA_MERGE_GROUP_SHA and SVEGA_MERGE_GROUP_BASE_SHA' : '';
  return `Check SVEGA_PR_NUMBER and SVEGA_PR_HEAD_SHA${group}, active holds and required CI. `
    + `Refresh the independent review with svega pr record-review --pr ${prNumber}, `
    + `then run svega pr verify-features --pr ${prNumber} --by <reviewer>${trunkOption(request, trunkSha)}, `
    + `and check again with: ${check}`;
}
