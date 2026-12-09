import assert from 'node:assert/strict';
import test from 'node:test';
import type { HarnessStatus } from '../types.js';
import { executeUpgradeReconciliation } from './upgrade-apply.js';
import {
  buildUpgradePlan,
  buildUpgradeReconciliation,
  formatUpgradeApplyText,
  formatUpgradePlanText,
} from './upgrade.js';

function healthyClaude(): HarnessStatus {
  return {
    harness: 'claude',
    detected: true,
    hookInstalled: true,
    sessionStartInstalled: true,
    hookMode: 'native',
    hookPath: '/home/dev/.claude/settings.json',
    skillsInstalled: 6,
    skillPaths: ['/home/dev/.claude/skills/svega'],
  };
}

test('buildUpgradePlan reports upToDate when init version, harnesses, and packs are current', () => {
  const plan = buildUpgradePlan({
    currentVersion: '0.2.0',
    configExists: true,
    lastInitVersion: '0.2.0',
    harnesses: [healthyClaude()],
    packs: [{ id: 'acme-web', source: '/packs/acme-web', kind: 'local-external', findings: [] }],
  });
  assert.equal(plan.upToDate, true);
  assert.deepEqual(plan.findings, []);
  assert.deepEqual(plan.actions, []);
  assert.equal(plan.next, 'none — Vega is up to date');
  assert.match(formatUpgradePlanText(plan), /Nothing to upgrade/);
});

test('buildUpgradePlan plans harness refresh, pack migration, bootstrap refresh, and skips non-local or errored packs', () => {
  const plan = buildUpgradePlan({
    currentVersion: '0.2.0',
    configExists: true,
    lastInitVersion: '0.1.0',
    harnesses: [
      {
        ...healthyClaude(),
        hookInstalled: false,
        sessionStartInstalled: false,
        staleSkills: ['svega'],
        retiredSkills: ['old-skill'],
      },
    ],
    packs: [
      {
        id: 'local-project',
        source: '/packs/local-project',
        kind: 'local-external',
        findings: [
          {
            code: 'pack-missing-match',
            severity: 'warn',
            target: 'local-project',
            message: 'Missing match.repos',
            autoFixable: true,
            fixCommand: 'svega pack migrate local-project --apply --match-repo acme/app',
          },
          {
            code: 'pack-bootstrap-drift',
            severity: 'warn',
            target: 'local-project',
            message: 'Missing verify-surface:cli',
            autoFixable: true,
            fixCommand: 'svega upgrade --apply',
          },
        ],
      },
      {
        id: 'remote-org',
        source: 'https://example.test/org-pack.tgz',
        kind: 'remote',
        findings: [],
      },
      {
        id: 'tampered',
        source: '/packs/tampered',
        kind: 'local-external',
        findings: [
          {
            code: 'pack-pin-mismatch',
            severity: 'error',
            target: 'tampered',
            message: 'SHA-256 mismatch',
            autoFixable: false,
            fixCommand: 'svega pack sync --force',
          },
        ],
      },
    ],
  });

  assert.equal(plan.upToDate, false);
  assert.equal(plan.next, 'svega upgrade --apply');
  assert.deepEqual(
    plan.findings.map(({ code }) => code),
    [
      'init-version-drift',
      'harnesses-outdated',
      'skills-stale',
      'retired-skills-present',
      'pack-missing-match',
      'pack-bootstrap-drift',
      'pack-pin-mismatch',
    ],
  );
  assert.deepEqual(
    plan.actions.map(({ kind, target }) => ({ kind, target })),
    [
      { kind: 'refresh-harnesses', target: 'claude' },
      { kind: 'update-init-version', target: 'config.json' },
      { kind: 'migrate-pack', target: 'local-project' },
      { kind: 'refresh-bootstrap', target: 'local-project' },
    ],
  );
  assert.ok(plan.reconciliation !== undefined);
  assert.equal(plan.reconciliation.autoCount, 3);
  assert.equal(plan.reconciliation.manualCount, 1);
  assert.equal(plan.reconciliation.infoCount, 1);
  assert.ok(plan.reconciliation.decisions.some((d) => d.kind === 'info' && d.target === 'remote-org'));
  assert.ok(plan.reconciliation.decisions.some((d) => d.kind === 'manual' && d.finding.target === 'tampered'));

  const planText = formatUpgradePlanText(plan);
  assert.match(planText, /v0\.1\.0 -> v0\.2\.0/);
  assert.match(planText, /ERROR pack-pin-mismatch/);
  assert.match(planText, /next: svega upgrade --apply/);

  const applyText = formatUpgradeApplyText({
    currentVersion: '0.2.0',
    outcome: 'clean',
    before: plan,
    after: { ...plan, upToDate: true, findings: [], actions: [], next: 'none — Vega is up to date' },
    units: [{ kind: 'applied', unitId: 'rule-set:local-project', actions: [{ kind: 'refresh-bootstrap', target: 'local-project', summary: 'Applied check:lint' }] }],
    remainingManual: [],
    applied: [{ kind: 'refresh-bootstrap', target: 'local-project', summary: 'Applied check:lint' }],
    skipped: [{ kind: 'skip', target: 'remote-org', summary: 'Skipped remote pack', reason: 'Remote pack' }],
    baselineReminder: true,
    next: 'svega baseline --update',
  });
  assert.match(applyText, /Applied:/);
  assert.match(applyText, /Skipped:/);
  assert.match(applyText, /svega baseline --update/);
});

test('buildUpgradePlan surfaces manual next command when only non-auto-fixable findings exist', () => {
  const plan = buildUpgradePlan({
    currentVersion: '0.2.0',
    configExists: true,
    lastInitVersion: '0.2.0',
    harnesses: [healthyClaude()],
    packs: [
      {
        id: 'future-pack',
        source: '/packs/future-pack',
        kind: 'local-external',
        findings: [
          {
            code: 'pack-min-version-unsatisfied',
            severity: 'error',
            target: 'future-pack',
            message: 'Pack future-pack requires svega >= 99.0.0',
            autoFixable: false,
            fixCommand: 'npm install -g @sendatz/vega@latest',
          },
        ],
      },
    ],
  });
  assert.equal(plan.upToDate, false);
  assert.equal(plan.next, 'npm install -g @sendatz/vega@latest');
  assert.deepEqual(plan.actions, []);
});

test('executeUpgradeReconciliation detects post-apply non-convergence with injected no-op executor', async () => {
  const observation = buildUpgradeReconciliation({
    currentVersion: '0.3.0',
    configExists: true,
    configPath: '/tmp/config.json',
    lastInitVersion: '0.2.0',
    harnesses: [],
    packs: [],
  });
  assert.equal(observation.preparedUnits.length, 1);

  let observeCalls = 0;
  const result = await executeUpgradeReconciliation({
    observe: async () => {
      observeCalls += 1;
      return observation;
    },
    executeUnit: async (unit) => ({
      kind: 'applied',
      unitId: unit.unitId,
      actions: unit.actions,
    }),
  });

  assert.equal(observeCalls, 2);
  assert.equal(result.outcome, 'incomplete');
  assert.equal(result.after.upToDate, false);
  const text = formatUpgradeApplyText(result);
  assert.doesNotMatch(text, /Nothing to upgrade|Vega is up to date/);
  assert.match(text, /incomplete/i);
});

test('executeUpgradeReconciliation applies auto unit, retains manual finding, and never claims clean', async () => {
  const tamperedPack = {
    id: 'tampered-pack',
    source: '/packs/tampered-pack',
    kind: 'local-external' as const,
    findings: [
      {
        code: 'pack-pin-mismatch' as const,
        severity: 'error' as const,
        target: 'tampered-pack',
        message: 'SHA-256 mismatch for pack tampered-pack',
        autoFixable: false,
        fixCommand: 'svega pack sync --update-all-checksums',
      },
    ],
  };

  let initVersion = '0.2.0';
  const result = await executeUpgradeReconciliation({
    observe: async () => buildUpgradeReconciliation({
      currentVersion: '0.3.0',
      configExists: true,
      configPath: '/tmp/config.json',
      lastInitVersion: initVersion,
      harnesses: [],
      packs: [tamperedPack],
    }),
    executeUnit: async (unit) => {
      if (unit.kind === 'settings') {
        initVersion = unit.nextLastInitVersion;
        return { kind: 'applied', unitId: unit.unitId, actions: unit.actions };
      }
      return { kind: 'failed', unitId: unit.unitId, detail: 'unexpected unit' };
    },
  });

  assert.equal(result.outcome, 'needs-attention');
  assert.equal(result.applied.length, 1);
  assert.equal(result.remainingManual.length, 1);
  assert.equal(result.remainingManual[0]?.code, 'pack-pin-mismatch');
  assert.equal(result.next, 'svega pack sync --update-all-checksums');
  const text = formatUpgradeApplyText(result);
  assert.doesNotMatch(text, /Nothing to upgrade|Vega is up to date/);
  assert.match(text, /Remaining manual items:/);
  assert.match(text, /svega pack sync --update-all-checksums/);
});

test('buildUpgradeReconciliation surfaces modifiedSkills and hookConflicts as manual and partial skills as auto-fixable', () => {
  const modifiedOut = buildUpgradeReconciliation({
    currentVersion: '0.3.0',
    configExists: true,
    lastInitVersion: '0.3.0',
    harnesses: [{ ...healthyClaude(), modifiedSkills: ['svega-verify'] }],
    packs: [],
  });
  assert.equal(modifiedOut.plan.upToDate, false);
  assert.equal(modifiedOut.plan.actions.length, 0);
  assert.equal(modifiedOut.plan.reconciliation?.manualCount, 1);
  assert.equal(modifiedOut.plan.reconciliation?.autoCount, 0);
  assert.equal(modifiedOut.plan.findings[0]?.code, 'skills-modified');

  const conflictOut = buildUpgradeReconciliation({
    currentVersion: '0.3.0',
    configExists: true,
    lastInitVersion: '0.3.0',
    harnesses: [{ ...healthyClaude(), harness: 'opencode', hookInstalled: false, hookConflicts: ['Non-Vega plugin'] }],
    packs: [],
  });
  assert.equal(conflictOut.plan.upToDate, false);
  assert.equal(conflictOut.plan.actions.length, 0);
  assert.equal(conflictOut.plan.reconciliation?.manualCount, 1);
  assert.equal(conflictOut.plan.findings[0]?.code, 'hook-conflict');

  const partialOut = buildUpgradeReconciliation({
    currentVersion: '0.3.0',
    configExists: true,
    lastInitVersion: '0.3.0',
    harnesses: [{ ...healthyClaude(), skillsInstalled: 5, missingSkills: ['svega-evolve'] }],
    packs: [],
  });
  assert.equal(partialOut.plan.upToDate, false);
  assert.equal(partialOut.plan.reconciliation?.autoCount, 1);
  assert.equal(partialOut.plan.findings[0]?.code, 'harnesses-outdated');
});
