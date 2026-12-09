import { createHash } from 'node:crypto';
import { BUNDLED_SKILLS } from './skill-ecosystem.js';
import type {
  BootstrapState,
  HarnessStatus,
  PolicyPackManifest,
  SupportedHarness,
  UpgradeAction,
  UpgradeAdvice,
  UpgradeApplyOutcome,
  UpgradeCoverage,
  UpgradeDecision,
  UpgradeFinding,
  UpgradePlan,
  UpgradeReconciliation,
  UpgradeScope,
  UpgradeUnitResult,
} from '../types.js';

export interface PreparedRuleSetChange {
  readonly packId: string;
  readonly localPath: string;
  readonly manifestPath: string;
  readonly expectedSha256: string;
  readonly nextManifest: PolicyPackManifest;
  readonly didMigrate: boolean;
  readonly migrationChanges: readonly string[];
  readonly didBootstrap: boolean;
  readonly bootstrapWritten: readonly string[];
  readonly bootstrapStatePath?: string;
  readonly nextBootstrapState?: BootstrapState;
  readonly addedCheckOrTest: boolean;
}

export type PreparedUpgradeUnit =
  | {
      readonly kind: 'integrations';
      readonly unitId: string;
      readonly harnesses: readonly SupportedHarness[];
      readonly target: string;
      readonly summary: string;
      readonly actions: readonly UpgradeAction[];
    }
  | {
      readonly kind: 'settings';
      readonly unitId: string;
      readonly configPath: string;
      readonly expectedLastInitVersion?: string;
      readonly nextLastInitVersion: string;
      readonly target: string;
      readonly summary: string;
      readonly actions: readonly UpgradeAction[];
    }
  | ({
      readonly kind: 'rule-set';
      readonly unitId: string;
      readonly target: string;
      readonly summary: string;
      readonly actions: readonly UpgradeAction[];
    } & PreparedRuleSetChange);

export interface UpgradePackSummary {
  readonly id: string;
  readonly source: string;
  readonly kind: 'local-external' | 'in-repo' | 'remote';
  readonly findings: readonly UpgradeFinding[];
  readonly skipReason?: string;
  readonly preparedChange?: PreparedRuleSetChange;
}

export interface UpgradePlanInput {
  readonly currentVersion: string;
  readonly configExists: boolean;
  readonly configPath?: string;
  readonly lastInitVersion?: string;
  readonly harnesses: readonly HarnessStatus[];
  readonly packs: readonly UpgradePackSummary[];
  readonly skipHarnesses?: boolean;
  readonly skipBootstrap?: boolean;
  readonly scope?: UpgradeScope;
  readonly outOfScopePackCount?: number;
  readonly registryError?: string;
}

export interface UpgradeBuildOutput {
  readonly plan: UpgradePlan;
  readonly preparedUnits: readonly PreparedUpgradeUnit[];
  readonly skippedActions: readonly UpgradeAction[];
}

export interface UpgradeApplyResult {
  readonly currentVersion: string;
  readonly outcome: UpgradeApplyOutcome;
  readonly before: UpgradePlan;
  readonly after: UpgradePlan;
  readonly units: readonly UpgradeUnitResult[];
  readonly remainingManual: readonly UpgradeFinding[];
  readonly applied: readonly UpgradeAction[];
  readonly skipped: readonly UpgradeAction[];
  readonly baselineReminder: boolean;
  readonly next: string;
}

const BLOCKING_FINDING_CODES = new Set<UpgradeFinding['code']>([
  'pack-pin-mismatch',
  'pack-schema-future',
  'pack-min-version-unsatisfied',
  'pack-unreadable',
  'registry-unreadable',
]);

function adviceForFinding(finding: UpgradeFinding): UpgradeAdvice {
  const cmd = finding.fixCommand.trim();
  const isConcreteCommand = (cmd.startsWith('svega ') || cmd.startsWith('npm '))
    && !cmd.includes('<')
    && !cmd.includes('>');
  if (isConcreteCommand) {
    return {
      kind: 'command',
      argv: cmd.split(/\s+/),
      command: cmd,
      explanation: finding.message,
    };
  }
  return { kind: 'instruction', text: cmd };
}

function computePlanDigest(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function isUnavailableFinding(finding: UpgradeFinding): boolean {
  return finding.code === 'pack-unreadable' || finding.code === 'registry-unreadable';
}

export function buildUpgradeReconciliation(input: UpgradePlanInput): UpgradeBuildOutput {
  const scope: UpgradeScope = input.scope ?? { kind: 'installation' };
  const findings: UpgradeFinding[] = [];
  const actions: UpgradeAction[] = [];
  const decisions: UpgradeDecision[] = [];
  const preparedUnits: PreparedUpgradeUnit[] = [];
  const skippedActions: UpgradeAction[] = [];
  const inspected: string[] = ['installation'];
  const excluded: string[] = [];

  if (input.registryError !== undefined) {
    const registryFinding: UpgradeFinding = {
      code: 'registry-unreadable',
      severity: 'error',
      target: 'packs.json',
      message: `Could not read policy pack registry: ${input.registryError}`,
      autoFixable: false,
      fixCommand: 'Inspect packs.json and fix or recreate the pack registry',
    };
    findings.push(registryFinding);
    decisions.push({
      kind: 'unavailable',
      finding: registryFinding,
      fix: adviceForFinding(registryFinding),
    });
  }

  const initDrift = input.configExists && input.lastInitVersion !== input.currentVersion;
  const initFinding: UpgradeFinding | undefined = initDrift
    ? {
        code: 'init-version-drift',
        severity: 'warn',
        target: 'config.json',
        message: input.lastInitVersion === undefined
          ? `Global config has no recorded init version (running v${input.currentVersion}).`
          : `Global config was initialized by v${input.lastInitVersion} (running v${input.currentVersion}).`,
        autoFixable: !input.skipHarnesses,
        fixCommand: 'svega upgrade --apply',
      }
    : undefined;

  const detectedHarnesses = input.harnesses.filter((status) => status.detected);
  const harnessAutoFindings: UpgradeFinding[] = [];
  const harnessManualFindings: UpgradeFinding[] = [];
  let harnessesNeedRefresh = false;

  if (!input.skipHarnesses) {
    if (initFinding !== undefined) {
      findings.push(initFinding);
    }
    for (const status of detectedHarnesses) {
      const hasHookConflict = (status.hookConflicts?.length ?? 0) > 0;
      if (hasHookConflict) {
        harnessManualFindings.push({
          code: 'hook-conflict',
          severity: 'warn',
          target: status.harness,
          message: `Harness ${status.harness} has a hook conflict: ${status.hookConflicts?.join('; ') ?? ''}.`,
          autoFixable: false,
          fixCommand: 'Inspect the existing hook or plugin file, resolve the conflict, and re-run svega upgrade --apply',
        });
      }

      const hookNeedsRefresh = !hasHookConflict
        && (!status.hookInstalled || (status.hookDriftReasons?.length ?? 0) > 0);
      const expectedSkills = status.expectedSkillsCount ?? BUNDLED_SKILLS.length;
      const missingSkillList = status.missingSkills ?? [];
      const hasMissingSkills = missingSkillList.length > 0
        || (status.missingSkills === undefined && status.skillsInstalled < expectedSkills);

      if (hookNeedsRefresh || hasMissingSkills) {
        harnessesNeedRefresh = true;
        const message = hookNeedsRefresh
          ? (status.hookDriftReasons !== undefined && status.hookDriftReasons.length > 0
              ? `Harness ${status.harness} hooks need update: ${status.hookDriftReasons.join('; ')}.`
              : `Harness ${status.harness} hooks are missing or outdated.`)
          : missingSkillList.length > 0
            ? `Harness ${status.harness} is missing bundled skills: ${missingSkillList.join(', ')}.`
            : `Harness ${status.harness} has ${status.skillsInstalled} of ${expectedSkills} bundled skills installed.`;
        harnessAutoFindings.push({
          code: 'harnesses-outdated',
          severity: 'warn',
          target: status.harness,
          message,
          autoFixable: true,
          fixCommand: 'svega upgrade --apply',
        });
      }

      if (status.brokenSkills !== undefined && status.brokenSkills.length > 0) {
        harnessManualFindings.push({
          code: 'harnesses-outdated',
          severity: 'warn',
          target: status.harness,
          message: `Harness ${status.harness} has broken skill symlinks: ${status.brokenSkills.join(', ')}.`,
          autoFixable: false,
          fixCommand: 'Remove the broken skill symlinks and run svega upgrade --apply',
        });
      }

      if (status.staleSkills !== undefined && status.staleSkills.length > 0) {
        harnessesNeedRefresh = true;
        harnessAutoFindings.push({
          code: 'skills-stale',
          severity: 'warn',
          target: status.harness,
          message: `Harness ${status.harness} has stale copy-mode skills: ${status.staleSkills.join(', ')}.`,
          autoFixable: true,
          fixCommand: 'svega upgrade --apply',
        });
      }

      if (status.modifiedSkills !== undefined && status.modifiedSkills.length > 0) {
        harnessManualFindings.push({
          code: 'skills-modified',
          severity: 'warn',
          target: status.harness,
          message: `Harness ${status.harness} has locally modified copy-mode skills: ${status.modifiedSkills.join(', ')}. Vega preserves local edits.`,
          autoFixable: false,
          fixCommand: 'Review local edits in the modified skill directories, remove them if you want Vega to replace them, and run svega upgrade --apply',
        });
      }

      if (status.retiredSkills !== undefined && status.retiredSkills.length > 0) {
        harnessesNeedRefresh = true;
        harnessAutoFindings.push({
          code: 'retired-skills-present',
          severity: 'warn',
          target: status.harness,
          message: `Harness ${status.harness} has retired skills: ${status.retiredSkills.join(', ')}.`,
          autoFixable: true,
          fixCommand: 'svega upgrade --apply',
        });
      }
    }
    findings.push(...harnessAutoFindings, ...harnessManualFindings);

    if ((harnessesNeedRefresh || initDrift) && detectedHarnesses.length > 0) {
      const harnessNames = detectedHarnesses.map(({ harness }) => harness);
      const target = harnessNames.join(', ');
      const action: UpgradeAction = {
        kind: 'refresh-harnesses',
        target,
        summary: `Refresh hooks and skills for ${target}`,
      };
      actions.push(action);
      const unitId = `integrations:${harnessNames.join('+')}`;
      decisions.push({
        kind: 'change',
        unitId,
        unitKind: 'integrations',
        target,
        summary: action.summary,
        findings: harnessAutoFindings.length > 0 ? harnessAutoFindings : initFinding === undefined ? [] : [initFinding],
        actions: [action],
      });
      preparedUnits.push({
        kind: 'integrations',
        unitId,
        harnesses: harnessNames,
        target,
        summary: action.summary,
        actions: [action],
      });
    }

    for (const manualFinding of harnessManualFindings) {
      decisions.push({
        kind: 'manual',
        finding: manualFinding,
        fix: adviceForFinding(manualFinding),
        severity: manualFinding.severity,
      });
    }

    if (initDrift || (harnessesNeedRefresh && input.configExists && input.lastInitVersion !== input.currentVersion)) {
      const action: UpgradeAction = {
        kind: 'update-init-version',
        target: 'config.json',
        summary: `Record lastInitVersion ${input.currentVersion} in config.json`,
      };
      actions.push(action);
      const unitId = `settings:config.json:${input.currentVersion}`;
      decisions.push({
        kind: 'change',
        unitId,
        unitKind: 'settings',
        target: 'config.json',
        summary: action.summary,
        findings: initFinding === undefined ? [] : [initFinding],
        actions: [action],
      });
      preparedUnits.push({
        kind: 'settings',
        unitId,
        configPath: input.configPath ?? 'config.json',
        ...(input.lastInitVersion === undefined ? {} : { expectedLastInitVersion: input.lastInitVersion }),
        nextLastInitVersion: input.currentVersion,
        target: 'config.json',
        summary: action.summary,
        actions: [action],
      });
    }
  } else {
    excluded.push('integrations');
    const hasSkippedHarnessWork = initDrift || detectedHarnesses.some((status) => {
      const expectedSkills = status.expectedSkillsCount ?? BUNDLED_SKILLS.length;
      const hasMissingSkills = (status.missingSkills?.length ?? 0) > 0
        || (status.missingSkills === undefined && status.skillsInstalled < expectedSkills);
      return !status.hookInstalled
        || (status.hookDriftReasons?.length ?? 0) > 0
        || (status.hookConflicts?.length ?? 0) > 0
        || hasMissingSkills
        || (status.brokenSkills?.length ?? 0) > 0
        || (status.staleSkills?.length ?? 0) > 0
        || (status.modifiedSkills?.length ?? 0) > 0
        || (status.retiredSkills?.length ?? 0) > 0;
    });
    if (hasSkippedHarnessWork) {
      skippedActions.push({
        kind: 'skip',
        target: 'integrations',
        summary: 'Skip integrations and init-version refresh',
        reason: '--skip-integrations specified',
      });
    }
  }

  if (input.skipBootstrap) {
    excluded.push('generated-rules');
  }

  const sortedPacks = [...input.packs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  for (const pack of sortedPacks) {
    inspected.push(`pack:${pack.id}`);
    const packFindings = input.skipBootstrap
      ? pack.findings.filter((finding) => finding.code !== 'pack-bootstrap-drift')
      : pack.findings;
    findings.push(...packFindings);

    const blockingError = packFindings.find((finding) => BLOCKING_FINDING_CODES.has(finding.code));
    if (blockingError !== undefined) {
      for (const finding of packFindings) {
        if (isUnavailableFinding(finding)) {
          decisions.push({
            kind: 'unavailable',
            finding,
            fix: adviceForFinding(finding),
          });
        } else {
          decisions.push({
            kind: 'manual',
            finding,
            fix: adviceForFinding(finding),
            severity: finding.severity,
          });
        }
      }
      skippedActions.push({
        kind: 'skip',
        target: pack.id,
        summary: `Skip pack ${pack.id}`,
        reason: blockingError.message,
      });
      continue;
    }

    if (pack.kind !== 'local-external') {
      const defaultReason = pack.kind === 'remote'
        ? 'Remote rule set is never rewritten in place; run svega pack sync to update.'
        : 'In-repo rule set is never rewritten by Vega; update it in the repository.';
      const reason = pack.skipReason ?? defaultReason;
      if (packFindings.length === 0) {
        decisions.push({
          kind: 'info',
          target: pack.id,
          message: reason,
        });
      } else {
        for (const finding of packFindings) {
          if (isUnavailableFinding(finding)) {
            decisions.push({
              kind: 'unavailable',
              finding,
              fix: adviceForFinding(finding),
            });
          } else {
            decisions.push({
              kind: 'manual',
              finding,
              fix: adviceForFinding(finding),
              severity: finding.severity,
            });
          }
        }
      }
      skippedActions.push({
        kind: 'skip',
        target: pack.id,
        summary: `Skip ${pack.kind} pack ${pack.id}`,
        reason,
      });
      continue;
    }

    const packActions: UpgradeAction[] = [];
    const autoFindings: UpgradeFinding[] = [];
    const manualFindings: UpgradeFinding[] = [];

    const needsMigration = packFindings.some((finding) =>
      (finding.code === 'pack-schema-outdated' || finding.code === 'pack-missing-match') && finding.autoFixable,
    );
    const hasBootstrapDrift = packFindings.some((finding) =>
      finding.code === 'pack-bootstrap-drift' && finding.autoFixable,
    );

    for (const finding of packFindings) {
      if (finding.autoFixable && (
        finding.code === 'pack-schema-outdated'
        || finding.code === 'pack-missing-match'
        || finding.code === 'pack-bootstrap-drift'
      )) {
        autoFindings.push(finding);
      } else {
        manualFindings.push(finding);
      }
    }

    if (needsMigration) {
      packActions.push({
        kind: 'migrate-pack',
        target: pack.id,
        summary: `Migrate local pack ${pack.id} manifest and re-pin SHA-256`,
      });
    }
    if (hasBootstrapDrift) {
      packActions.push({
        kind: 'refresh-bootstrap',
        target: pack.id,
        summary: `Apply new auto-tier bootstrap items to ${pack.id} and re-pin SHA-256`,
      });
    } else if (input.skipBootstrap && pack.findings.some((finding) => finding.code === 'pack-bootstrap-drift')) {
      skippedActions.push({
        kind: 'skip',
        target: pack.id,
        summary: `Skip bootstrap refresh for ${pack.id}`,
        reason: '--skip-generated-rules specified',
      });
    }

    if (packActions.length > 0) {
      actions.push(...packActions);
      const unitId = `rule-set:${pack.id}`;
      const summary = packActions.map((a) => a.summary).join('; ');
      decisions.push({
        kind: 'change',
        unitId,
        unitKind: 'rule-set',
        target: pack.id,
        summary,
        findings: autoFindings,
        actions: packActions,
      });
      if (pack.preparedChange !== undefined) {
        preparedUnits.push({
          kind: 'rule-set',
          unitId,
          target: pack.id,
          summary,
          actions: packActions,
          ...pack.preparedChange,
        });
      }
    }

    for (const finding of manualFindings) {
      decisions.push({
        kind: 'manual',
        finding,
        fix: adviceForFinding(finding),
        severity: finding.severity,
      });
    }
  }

  const autoCount = decisions.filter((d) => d.kind === 'change').length;
  const manualCount = decisions.filter((d) => d.kind === 'manual').length;
  const unavailableCount = decisions.filter((d) => d.kind === 'unavailable').length;
  const infoCount = decisions.filter((d) => d.kind === 'info').length;

  const coverage: UpgradeCoverage = {
    selected: scope,
    inspected,
    excluded,
    outOfScopePackCount: input.outOfScopePackCount ?? 0,
  };

  const digest = computePlanDigest({
    currentVersion: input.currentVersion,
    scope,
    coverage,
    decisions,
  });

  const reconciliation: UpgradeReconciliation = {
    scope,
    coverage,
    decisions,
    autoCount,
    manualCount,
    unavailableCount,
    infoCount,
    digest,
  };

  const upToDate = autoCount === 0 && manualCount === 0 && unavailableCount === 0;
  const firstErrorFinding = findings.find((finding) => finding.severity === 'error');
  const next = upToDate
    ? 'none — Vega is up to date'
    : autoCount > 0
      ? 'svega upgrade --apply'
      : (firstErrorFinding?.fixCommand ?? findings[0]?.fixCommand ?? 'svega doctor');

  const plan: UpgradePlan = {
    currentVersion: input.currentVersion,
    ...(input.lastInitVersion === undefined ? {} : { lastInitVersion: input.lastInitVersion }),
    upToDate,
    findings,
    actions,
    next,
    reconciliation,
  };

  return { plan, preparedUnits, skippedActions };
}

export function buildUpgradePlan(input: UpgradePlanInput): UpgradePlan {
  return buildUpgradeReconciliation(input).plan;
}

function formatScopeLine(reconciliation: UpgradeReconciliation): string | undefined {
  const { scope, coverage } = reconciliation;
  if (scope.kind === 'installation') {
    const suffix = coverage.outOfScopePackCount > 0
      ? ` (${coverage.outOfScopePackCount} registered ${coverage.outOfScopePackCount === 1 ? 'rule set' : 'rule sets'} outside this check)`
      : '';
    return `Scope: installation only${suffix}. Use --cwd to check a repository, or --all-packs to check registered rule sets.`;
  }
  if (scope.kind === 'repository') {
    const suffix = coverage.outOfScopePackCount > 0
      ? ` (${coverage.outOfScopePackCount} other ${coverage.outOfScopePackCount === 1 ? 'rule set' : 'rule sets'} outside this repository)`
      : '';
    return `Scope: repository ${scope.repoSlug}${suffix}`;
  }
  return scope.repoSlug === undefined
    ? 'Scope: all registered rule sets (outside Git)'
    : `Scope: all registered rule sets (repository context: ${scope.repoSlug})`;
}

export function formatUpgradePlanText(plan: UpgradePlan): string {
  const scopeLine = plan.reconciliation === undefined ? undefined : formatScopeLine(plan.reconciliation);
  if (plan.upToDate) {
    return [
      `Vega v${plan.currentVersion} — Nothing to upgrade.`,
      ...(scopeLine === undefined ? [] : [scopeLine]),
      `next: ${plan.next}`,
    ].join('\n');
  }
  const header = plan.lastInitVersion === undefined
    ? `Vega upgrade plan (v${plan.currentVersion})`
    : `Vega upgrade plan (v${plan.lastInitVersion} -> v${plan.currentVersion})`;
  const lines = [
    header,
    ...(scopeLine === undefined ? [] : [scopeLine]),
    'Findings:',
  ];
  for (const finding of plan.findings) {
    lines.push(`  ${finding.severity.toUpperCase()} ${finding.code} (${finding.target}) — ${finding.message}`);
  }
  if (plan.actions.length > 0) {
    lines.push('Planned actions:');
    for (const action of plan.actions) {
      const reason = action.reason === undefined ? '' : ` (${action.reason})`;
      lines.push(`  ${action.kind} ${action.target} — ${action.summary}${reason}`);
    }
  }
  if (plan.reconciliation !== undefined && plan.reconciliation.coverage.excluded.length > 0) {
    lines.push(`Excluded: ${plan.reconciliation.coverage.excluded.join(', ')}`);
  }
  lines.push(`next: ${plan.next}`);
  return lines.join('\n');
}

export function formatUpgradeApplyText(result: UpgradeApplyResult): string {
  const isCleanEmpty = result.outcome === 'clean'
    && result.applied.length === 0
    && result.skipped.length === 0;
  const header = isCleanEmpty
    ? `Vega v${result.currentVersion} — Nothing to upgrade.`
    : result.outcome === 'clean'
      ? `Vega upgrade v${result.currentVersion}`
      : `Vega upgrade v${result.currentVersion} (${result.outcome})`;
  const lines = [header];

  const scopeLine = result.after.reconciliation === undefined
    ? undefined
    : formatScopeLine(result.after.reconciliation);
  if (scopeLine !== undefined && result.after.reconciliation?.scope.kind === 'installation') {
    lines.push(scopeLine);
  }

  if (result.applied.length > 0) {
    lines.push('Applied:');
    for (const action of result.applied) {
      lines.push(`  ${action.kind} ${action.target} — ${action.summary}`);
    }
  }

  const failedUnits = result.units.filter((unit) =>
    unit.kind === 'stale'
    || unit.kind === 'rolled-back'
    || unit.kind === 'recovery-required'
    || unit.kind === 'failed',
  );
  if (failedUnits.length > 0) {
    lines.push('Incomplete or failed units:');
    for (const unit of failedUnits) {
      lines.push(`  ${unit.kind.toUpperCase()} ${unit.unitId} — ${unit.detail}`);
    }
  }

  if (result.remainingManual.length > 0) {
    lines.push('Remaining manual items:');
    for (const finding of result.remainingManual) {
      lines.push(`  ${finding.severity.toUpperCase()} ${finding.code} (${finding.target}) — ${finding.message}`);
      lines.push(`    fix: ${finding.fixCommand}`);
    }
  }

  if (result.outcome === 'incomplete' && result.after.actions.length > 0) {
    lines.push('Remaining automatic items (did not converge):');
    for (const action of result.after.actions) {
      lines.push(`  ${action.kind} ${action.target} — ${action.summary}`);
    }
  }

  if (result.skipped.length > 0) {
    lines.push('Skipped:');
    for (const action of result.skipped) {
      const reason = action.reason === undefined ? '' : ` — ${action.reason}`;
      lines.push(`  ${action.target}: ${action.summary}${reason}`);
    }
  }
  if (result.baselineReminder) {
    lines.push('Reminder: new checks or tests were added; run svega baseline record to record existing findings.');
  }
  lines.push(`next: ${result.next}`);
  return lines.join('\n');
}
