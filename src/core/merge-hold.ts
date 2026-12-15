import type { LandingAction } from '../types.js';
import type { RequiredCiVerdict } from './required-ci.js';

export type MergeHold =
  | { readonly kind: 'ci-unreadable'; readonly reason: string }
  | { readonly kind: 'ci-failed' | 'ci-pending' | 'ci-unconfirmed'; readonly checks: readonly string[] }
  | { readonly kind: 'impact-unresolved'; readonly impact: LandingAction | 'not-evaluated' };

export function mergeHold(ci: RequiredCiVerdict, impact: LandingAction | undefined): MergeHold | undefined {
  if ('reason' in ci) return { kind: 'ci-unreadable', reason: ci.reason };

  switch (ci.status) {
    case 'failed':
      return { kind: 'ci-failed', checks: ci.checks.filter(({ state }) => state === 'failed').map(({ name }) => name) };
    case 'pending':
      return { kind: 'ci-pending', checks: ci.checks.filter(({ state }) => state === 'pending').map(({ name }) => name) };
    case 'missing':
    case 'unproven':
      return {
        kind: 'ci-unconfirmed',
        checks: ci.checks.filter(({ state }) => state === 'missing' || state === 'unproven').map(({ name }) => name),
      };
    case 'passed':
    case 'none-required':
      return impact === 'merge' ? undefined : { kind: 'impact-unresolved', impact: impact ?? 'not-evaluated' };
  }
}
