import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WorkItem } from '../types.js';
import { hasCode } from './lock-owner.js';

interface LandingAttemptTarget {
  readonly prNumber: number;
  readonly headSha: string;
}

export type LandingAttemptHold = 'merge-requested' | 'merge-record-unavailable';
export type ClaimLandingAttempt = (target: LandingAttemptTarget) => LandingAttemptHold | undefined;

function attemptPath(evidenceDir: string, { prNumber, headSha }: LandingAttemptTarget): string | undefined {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(headSha)) return undefined;
  return join(evidenceDir, 'landing-attempts', `${prNumber}-${headSha.toLowerCase()}`);
}

export function findLandingAttempt(
  evidenceDir: string, target: LandingAttemptTarget, items: readonly WorkItem[] = [], taskId?: string,
): LandingAttemptHold | undefined {
  const path = attemptPath(evidenceDir, target);
  if (path === undefined) return 'merge-record-unavailable';
  try {
    if (items.some((item) => (item.id === taskId || item.pr === target.prNumber) && item.stage === 'review-passed'
      && item.landingPending !== undefined && item.gate.headSha === target.headSha)) return 'merge-requested';
    if (!lstatSync(dirname(path)).isDirectory()) return 'merge-record-unavailable';
    lstatSync(path);
    return 'merge-requested';
  } catch (error) {
    return hasCode(error, 'ENOENT') ? undefined : 'merge-record-unavailable';
  }
}

export function claimLandingAttempt(evidenceDir: string, target: LandingAttemptTarget): LandingAttemptHold | undefined {
  const path = attemptPath(evidenceDir, target);
  if (path === undefined) return 'merge-record-unavailable';
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (!lstatSync(dirname(path)).isDirectory()) return 'merge-record-unavailable';
    writeFileSync(path, '', { flag: 'wx', mode: 0o600, flush: true });
    return undefined;
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) return 'merge-record-unavailable';
    return findLandingAttempt(evidenceDir, target) ?? 'merge-record-unavailable';
  }
}

export function landingAttemptReason(hold: LandingAttemptHold, prNumber: number): string {
  return hold === 'merge-requested'
    ? `Vega already recorded a merge request for PR #${prNumber} at this commit. GitHub may have received it, so Vega will not send another. `
      + 'Check the pull request on GitHub. Only a new reviewed commit allows another request.'
    : `Vega cannot read or record merge requests for PR #${prNumber} in its local cache. This command sent no merge request.`;
}
