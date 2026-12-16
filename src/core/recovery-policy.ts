import type { AutomationHold } from './automation-hold.js';
import { computeConfigHash } from './trust.js';

const SHA256 = /^[0-9a-f]{64}$/;

export function recoveryPolicyDigest(
  policyDigest: string,
  featureIds: readonly string[],
  resolved: readonly AutomationHold[],
): string {
  const matchingIds = new Set<string>();
  for (const hold of resolved) {
    if (hold.featureId !== '*' && hold.featureId !== '@release' && !featureIds.includes(hold.featureId)) continue;
    if (typeof hold.id !== 'string' || !SHA256.test(hold.id) || /^0+$/.test(hold.id)) {
      throw new TypeError('Invalid resolved automation hold ID.');
    }
    matchingIds.add(hold.id);
  }
  if (matchingIds.size === 0) return policyDigest;
  return computeConfigHash({ policyDigest, resolvedHoldIds: [...matchingIds].sort() });
}
