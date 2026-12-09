import type {
  UpgradeAction,
  UpgradeApplyOutcome,
  UpgradeFinding,
  UpgradePlan,
  UpgradeUnitResult,
} from '../types.js';
import type { PreparedUpgradeUnit, UpgradeApplyResult } from './upgrade.js';

export interface UpgradeObservation {
  readonly plan: UpgradePlan;
  readonly preparedUnits: readonly PreparedUpgradeUnit[];
  readonly skippedActions: readonly UpgradeAction[];
}

export interface UpgradeApplyPorts {
  readonly observe: () => Promise<UpgradeObservation>;
  readonly executeUnit: (unit: PreparedUpgradeUnit) => Promise<UpgradeUnitResult>;
}

function extractRemainingManual(plan: UpgradePlan): readonly UpgradeFinding[] {
  if (plan.reconciliation !== undefined) {
    const manual: UpgradeFinding[] = [];
    for (const decision of plan.reconciliation.decisions) {
      if (decision.kind === 'manual' || decision.kind === 'unavailable') {
        manual.push(decision.finding);
      }
    }
    return manual;
  }
  return plan.findings.filter((finding) => !finding.autoFixable);
}

export async function executeUpgradeReconciliation(
  ports: UpgradeApplyPorts,
): Promise<UpgradeApplyResult> {
  const beforeObs = await ports.observe();
  const units: UpgradeUnitResult[] = [];
  const applied: UpgradeAction[] = [];
  const skipped: UpgradeAction[] = [...beforeObs.skippedActions];
  let baselineReminder = false;

  for (const unit of beforeObs.preparedUnits) {
    let unitResult: UpgradeUnitResult;
    try {
      unitResult = await ports.executeUnit(unit);
    } catch (error) {
      unitResult = {
        kind: 'failed',
        unitId: unit.unitId,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    units.push(unitResult);
    if (unitResult.kind === 'applied') {
      applied.push(...unitResult.actions);
      if (unit.kind === 'rule-set' && unit.addedCheckOrTest) {
        baselineReminder = true;
      }
    } else if (
      unitResult.kind === 'stale'
      || unitResult.kind === 'rolled-back'
      || unitResult.kind === 'recovery-required'
      || unitResult.kind === 'failed'
    ) {
      skipped.push({
        kind: 'skip',
        target: unit.target,
        summary: `Did not apply ${unit.target}`,
        reason: unitResult.detail,
      });
    }
  }

  let after: UpgradePlan = beforeObs.plan;
  let postObserveError: string | undefined;
  if (beforeObs.preparedUnits.length > 0) {
    try {
      const afterObs = await ports.observe();
      after = afterObs.plan;
    } catch (error) {
      postObserveError = error instanceof Error ? error.message : String(error);
    }
  }

  const remainingManual = extractRemainingManual(after);
  const hasFailedUnit = units.some(
    (unit) => unit.kind === 'failed' || unit.kind === 'rolled-back' || unit.kind === 'recovery-required',
  );
  const hasStaleUnit = units.some((unit) => unit.kind === 'stale');
  const remainingAuto = after.reconciliation?.autoCount ?? after.actions.length;
  const remainingUnavailable = after.reconciliation?.unavailableCount ?? 0;

  let outcome: UpgradeApplyOutcome;
  if (hasFailedUnit) {
    outcome = 'failed';
  } else if (postObserveError !== undefined || hasStaleUnit || remainingAuto > 0) {
    outcome = 'incomplete';
  } else if (remainingManual.length > 0 || remainingUnavailable > 0 || !after.upToDate) {
    outcome = 'needs-attention';
  } else {
    outcome = 'clean';
  }

  let next: string;
  if (outcome === 'clean') {
    next = baselineReminder
      ? 'svega baseline record'
      : applied.length > 0
        ? 'svega doctor'
        : 'none — Vega is up to date';
  } else if (outcome === 'incomplete') {
    next = 'svega upgrade';
  } else {
    const firstError = remainingManual.find((finding) => finding.severity === 'error');
    const fallback = after.next !== 'none — Vega is up to date' ? after.next : 'svega doctor';
    next = firstError?.fixCommand ?? remainingManual[0]?.fixCommand ?? fallback;
  }

  return {
    currentVersion: after.currentVersion,
    outcome,
    before: beforeObs.plan,
    after,
    units,
    remainingManual,
    applied,
    skipped,
    baselineReminder,
    next,
  };
}
