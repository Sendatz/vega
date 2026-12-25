import { createHash } from 'node:crypto';
import {
  listAutomationHolds, publishHoldBatch, recordAutomationHold,
  type AutomationHold, type AutomationIncident,
} from './automation-hold.js';

function incidentKey(incident: AutomationIncident): string {
  return JSON.stringify([incident.featureId, incident.revision, incident.reason, incident.policyDigest]);
}

function isResolvedError(error: unknown, incident: AutomationIncident): boolean {
  if (!(error instanceof Error)) return false;
  const id = createHash('sha256').update(incidentKey(incident)).digest('hex');
  return error.message === `Automation hold already resolved: ${id}`;
}

export async function recordLandedHolds(
  directory: string,
  incidents: readonly AutomationIncident[],
): Promise<{ readonly holds: readonly AutomationHold[]; readonly holdErrors: readonly string[] }> {
  const planned = new Map<string, number>();
  const recorded = new Map<string, AutomationHold>();
  const holdErrors: string[] = [];

  const published = await publishHoldBatch(directory, incidents).then(() => true, () => false);
  for (const [index, incident] of incidents.entries()) {
    const key = incidentKey(incident);
    if (!planned.has(key)) planned.set(key, index + 1);
    if (!published) {
      holdErrors.push(`Hold ${index + 1} could not be recorded.`);
      continue;
    }
    try {
      const hold = await recordAutomationHold(directory, incident);
      if (!recorded.has(key)) recorded.set(key, hold);
    } catch (error) {
      const resolved = isResolvedError(error, incident);
      holdErrors.push(resolved ? `Hold ${index + 1} is already resolved.` : `Hold ${index + 1} could not be recorded.`);
    }
  }

  let active: readonly AutomationHold[];
  try {
    active = await listAutomationHolds(directory);
  } catch {
    holdErrors.push('Active holds could not be verified.');
    return { holds: [], holdErrors };
  }

  const activeById = new Map(active.map((hold) => [hold.id, hold]));
  const holds: AutomationHold[] = [];
  for (const [key, index] of planned) {
    const persisted = recorded.get(key);
    if (persisted === undefined) continue;
    const hold = activeById.get(persisted.id);
    if (hold === undefined) holdErrors.push(`Hold ${index} is missing from the active store.`);
    else holds.push(hold);
  }
  return { holds, holdErrors };
}
