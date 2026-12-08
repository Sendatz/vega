import assert from 'node:assert/strict';
import test from 'node:test';
import type { HarnessStatus } from '../types.js';
import { buildUpgradePlan, formatUpgradeApplyText, formatUpgradePlanText } from './upgrade.js';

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
      { kind: 'skip', target: 'remote-org' },
      { kind: 'skip', target: 'tampered' },
    ],
  );

  const planText = formatUpgradePlanText(plan);
  assert.match(planText, /v0\.1\.0 -> v0\.2\.0/);
  assert.match(planText, /ERROR pack-pin-mismatch/);
  assert.match(planText, /next: svega upgrade --apply/);

  const applyText = formatUpgradeApplyText({
    currentVersion: '0.2.0',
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
});
