import {
  listAutomationHolds, recordAutomationHold,
  type AutomationHold, type AutomationIncident,
} from './automation-hold.js';

export async function recordLandedHolds(
  directory: string,
  incidents: readonly AutomationIncident[],
): Promise<{ readonly holds: readonly AutomationHold[]; readonly holdErrors: readonly string[] }> {
  const recorded = new Map<string, { readonly index: number; readonly hold: AutomationHold }>();
  const holdErrors: string[] = [];

  for (const [index, incident] of incidents.entries()) {
    try {
      const hold = await recordAutomationHold(directory, incident);
      if (!recorded.has(hold.id)) recorded.set(hold.id, { index: index + 1, hold });
    } catch (error) {
      const resolved = error instanceof Error && error.message.includes('already resolved');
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
  for (const [id, item] of recorded) {
    const hold = activeById.get(id);
    if (hold === undefined) holdErrors.push(`Hold ${item.index} is missing from the active store.`);
    else holds.push(hold);
  }
  return { holds, holdErrors };
}
