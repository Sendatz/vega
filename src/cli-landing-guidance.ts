import type { LandingRiskVerdict } from './core/risk-policy.js';

interface LandingRequest {
  readonly flag: (name: string) => boolean;
  readonly value: (name: string) => string | undefined;
}

interface LandingRecoveryInput {
  readonly prNumber: number;
  readonly target: string;
  readonly trunkSha: string;
  readonly mode: 'full' | 'stack';
  readonly risk: LandingRiskVerdict | undefined;
}

const landingModes = ['merge-commit', 'risk-auto', 'auto-merge', 'merge-queue'] as const;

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
