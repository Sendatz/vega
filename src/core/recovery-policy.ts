import type { AutomationHold } from './automation-hold.js';
import { computeConfigHash } from './trust.js';

const SHA256 = /^[0-9a-f]{64}$/;

function resolvedHoldIds(featureIds: readonly string[], resolved: readonly AutomationHold[]): readonly string[] {
  const matchingIds = new Set<string>();
  for (const hold of resolved) {
    if (hold.featureId !== '*' && hold.featureId !== '@release' && !featureIds.includes(hold.featureId)) continue;
    if (typeof hold.id !== 'string' || !SHA256.test(hold.id) || /^0+$/.test(hold.id)) {
      throw new TypeError('Invalid resolved automation hold ID.');
    }
    matchingIds.add(hold.id);
  }
  return [...matchingIds].sort();
}

export function recoveryPolicyDigest(
  policyDigest: string,
  featureIds: readonly string[],
  resolved: readonly AutomationHold[],
): string {
  const ids = resolvedHoldIds(featureIds, resolved);
  return ids.length === 0 ? policyDigest : computeConfigHash({ policyDigest, resolvedHoldIds: ids });
}

export function budgetRecoveryDigest(resolved: readonly AutomationHold[]): string | undefined {
  const ids = resolvedHoldIds([], resolved);
  return ids.length === 0 ? undefined : computeConfigHash({ resolvedHoldIds: ids });
}
