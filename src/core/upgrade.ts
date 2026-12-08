import type {
  HarnessStatus,
  UpgradeAction,
  UpgradeFinding,
  UpgradePlan,
} from '../types.js';

export interface UpgradePackSummary {
  readonly id: string;
  readonly source: string;
  readonly kind: 'local-external' | 'in-repo' | 'remote';
  readonly findings: readonly UpgradeFinding[];
  readonly skipReason?: string;
}

export interface UpgradePlanInput {
  readonly currentVersion: string;
  readonly configExists: boolean;
  readonly lastInitVersion?: string;
  readonly harnesses: readonly HarnessStatus[];
  readonly packs: readonly UpgradePackSummary[];
  readonly skipHarnesses?: boolean;
  readonly skipBootstrap?: boolean;
}

export interface UpgradeApplyResult {
  readonly currentVersion: string;
  readonly applied: readonly UpgradeAction[];
  readonly skipped: readonly UpgradeAction[];
  readonly baselineReminder: boolean;
  readonly next: string;
}

export function buildUpgradePlan(input: UpgradePlanInput): UpgradePlan {
  const findings: UpgradeFinding[] = [];
  const actions: UpgradeAction[] = [];

  const initDrift = input.configExists && input.lastInitVersion !== input.currentVersion;
  if (initDrift) {
    findings.push({
      code: 'init-version-drift',
      severity: 'warn',
      target: 'config.json',
      message: input.lastInitVersion === undefined
        ? `Global config has no recorded init version (running v${input.currentVersion}).`
        : `Global config was initialized by v${input.lastInitVersion} (running v${input.currentVersion}).`,
      autoFixable: true,
      fixCommand: 'svega upgrade --apply',
    });
  }

  const detectedHarnesses = input.harnesses.filter((status) => status.detected);
  let harnessesNeedRefresh = false;

  if (!input.skipHarnesses) {
    for (const status of detectedHarnesses) {
      if (!status.hookInstalled || status.skillsInstalled === 0) {
        harnessesNeedRefresh = true;
        findings.push({
          code: 'harnesses-outdated',
          severity: 'warn',
          target: status.harness,
          message: !status.hookInstalled
            ? `Harness ${status.harness} hooks are missing or outdated.`
            : `Harness ${status.harness} skills are not linked.`,
          autoFixable: true,
          fixCommand: 'svega upgrade --apply',
        });
      }
      if (status.staleSkills !== undefined && status.staleSkills.length > 0) {
        harnessesNeedRefresh = true;
        findings.push({
          code: 'skills-stale',
          severity: 'warn',
          target: status.harness,
          message: `Harness ${status.harness} has stale copy-mode skills: ${status.staleSkills.join(', ')}.`,
          autoFixable: true,
          fixCommand: 'svega upgrade --apply',
        });
      }
      if (status.retiredSkills !== undefined && status.retiredSkills.length > 0) {
        harnessesNeedRefresh = true;
        findings.push({
          code: 'retired-skills-present',
          severity: 'warn',
          target: status.harness,
          message: `Harness ${status.harness} has retired skills: ${status.retiredSkills.join(', ')}.`,
          autoFixable: true,
          fixCommand: 'svega upgrade --apply',
        });
      }
    }

    if ((harnessesNeedRefresh || initDrift) && detectedHarnesses.length > 0) {
      const names = detectedHarnesses.map(({ harness }) => harness).join(', ');
      actions.push({
        kind: 'refresh-harnesses',
        target: names,
        summary: `Refresh hooks and skills for ${names}`,
      });
    }
    if (initDrift) {
      actions.push({
        kind: 'update-init-version',
        target: 'config.json',
        summary: `Record lastInitVersion ${input.currentVersion} in config.json`,
      });
    }
  } else if (initDrift || detectedHarnesses.some((status) =>
    !status.hookInstalled || status.skillsInstalled === 0
    || (status.staleSkills?.length ?? 0) > 0 || (status.retiredSkills?.length ?? 0) > 0,
  )) {
    actions.push({
      kind: 'skip',
      target: 'harnesses',
      summary: 'Skip harness and init-version refresh',
      reason: '--skip-integrations specified',
    });
  }

  for (const pack of input.packs) {
    const packFindings = input.skipBootstrap
      ? pack.findings.filter((finding) => finding.code !== 'pack-bootstrap-drift')
      : pack.findings;
    findings.push(...packFindings);

    const blockingError = packFindings.find((finding) =>
      finding.code === 'pack-pin-mismatch' || finding.code === 'pack-min-version-unsatisfied',
    );
    if (blockingError !== undefined) {
      actions.push({
        kind: 'skip',
        target: pack.id,
        summary: `Skip pack ${pack.id}`,
        reason: blockingError.message,
      });
      continue;
    }

    if (pack.kind !== 'local-external') {
      const defaultReason = pack.kind === 'remote'
        ? 'Remote rule set is never rewritten in place; run svega rules sync to update.'
        : 'In-repo rule set is never rewritten by Vega; update it in the repository.';
      actions.push({
        kind: 'skip',
        target: pack.id,
        summary: `Skip ${pack.kind} pack ${pack.id}`,
        reason: pack.skipReason ?? defaultReason,
      });
      continue;
    }

    const needsMigration = packFindings.some((finding) =>
      (finding.code === 'pack-schema-outdated' || finding.code === 'pack-missing-match') && finding.autoFixable,
    );
    if (needsMigration) {
      actions.push({
        kind: 'migrate-pack',
        target: pack.id,
        summary: `Migrate local pack ${pack.id} manifest and re-pin SHA-256`,
      });
    }

    const hasBootstrapDrift = pack.findings.some((finding) => finding.code === 'pack-bootstrap-drift');
    if (hasBootstrapDrift) {
      if (input.skipBootstrap) {
        actions.push({
          kind: 'skip',
          target: pack.id,
          summary: `Skip bootstrap refresh for ${pack.id}`,
          reason: '--skip-generated-rules specified',
        });
      } else {
        actions.push({
          kind: 'refresh-bootstrap',
          target: pack.id,
          summary: `Apply new auto-tier bootstrap items to ${pack.id} and re-pin SHA-256`,
        });
      }
    }
  }

  const upToDate = findings.length === 0;
  const hasAutoAction = actions.some((action) => action.kind !== 'skip');
  const next = upToDate
    ? 'none — Vega is up to date'
    : hasAutoAction
      ? 'svega upgrade --apply'
      : (findings[0]?.fixCommand ?? 'svega doctor');

  return {
    currentVersion: input.currentVersion,
    ...(input.lastInitVersion === undefined ? {} : { lastInitVersion: input.lastInitVersion }),
    upToDate,
    findings,
    actions,
    next,
  };
}

export function formatUpgradePlanText(plan: UpgradePlan): string {
  if (plan.upToDate) {
    return [
      `Vega v${plan.currentVersion} — Nothing to upgrade.`,
      `next: ${plan.next}`,
    ].join('\n');
  }
  const header = plan.lastInitVersion === undefined
    ? `Vega upgrade plan (v${plan.currentVersion})`
    : `Vega upgrade plan (v${plan.lastInitVersion} -> v${plan.currentVersion})`;
  const lines = [header, 'Findings:'];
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
  lines.push(`next: ${plan.next}`);
  return lines.join('\n');
}

export function formatUpgradeApplyText(result: UpgradeApplyResult): string {
  const lines = [
    result.applied.length === 0 && result.skipped.length === 0
      ? `Vega v${result.currentVersion} — Nothing to upgrade.`
      : `Vega upgrade v${result.currentVersion}`,
  ];
  if (result.applied.length > 0) {
    lines.push('Applied:');
    for (const action of result.applied) {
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
