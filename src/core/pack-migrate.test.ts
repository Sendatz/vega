import assert from 'node:assert/strict';
import test from 'node:test';
import type { BootstrapProposal, PackRegistration, PolicyPackManifest } from '../types.js';
import {
  assertMinVegaVersion,
  compareSemver,
  CURRENT_PACK_SCHEMA_VERSION,
  diagnosePackUpgrade,
  isValidSemver,
  migratePackManifest,
  PACK_MIGRATIONS,
} from './pack-migrate.js';
import { mergePolicyPacks, validatePolicyPack } from './policy-pack.js';

test('semver validation and ordering follow semver precedence including prereleases', () => {
  assert.equal(CURRENT_PACK_SCHEMA_VERSION, 1);
  assert.deepEqual(PACK_MIGRATIONS, []);

  for (const valid of ['0.0.1', '0.1.0', '0.2.0', '1.2.3-alpha.1', '2.0.0-rc.10', '10.20.30-beta-1.2']) {
    assert.equal(isValidSemver(valid), true, valid);
  }
  for (const invalid of ['', '0.1', 'v0.2.0', '1.2.3.4', '0.2.0+build', 'latest', '1.2.x']) {
    assert.equal(isValidSemver(invalid), false, invalid);
  }

  const ordered = [
    '0.1.0',
    '0.2.0-1',
    '0.2.0-2',
    '0.2.0-alpha',
    '0.2.0-alpha.1',
    '0.2.0-alpha.2',
    '0.2.0-alpha.10',
    '0.2.0-alpha.beta',
    '0.2.0-beta',
    '0.2.0-beta.2',
    '0.2.0-rc.1',
    '0.2.0',
    '0.10.0',
    '1.0.0',
  ];
  for (let i = 0; i < ordered.length; i++) {
    const left = ordered[i];
    assert.ok(left !== undefined);
    assert.equal(compareSemver(left, left), 0);
    for (let j = i + 1; j < ordered.length; j++) {
      const right = ordered[j];
      assert.ok(right !== undefined);
      assert.equal(compareSemver(left, right), -1, `${left} < ${right}`);
      assert.equal(compareSemver(right, left), 1, `${right} > ${left}`);
    }
  }
  assert.throws(() => compareSemver('bad', '1.0.0'), /Invalid semver/);
});

test('minVegaVersion validates on manifests and enforces floor during policy merge', () => {
  const manifest = validatePolicyPack({
    version: 1,
    minVegaVersion: '0.2.0',
    id: 'future-guard',
    name: 'Future Guard',
    scope: 'team',
  });
  assert.equal(manifest.minVegaVersion, '0.2.0');
  assert.throws(() => validatePolicyPack({ ...manifest, minVegaVersion: 'not-semver' }), /minVegaVersion/);

  assert.doesNotThrow(() => assertMinVegaVersion(manifest, '0.2.0'));
  assert.doesNotThrow(() => assertMinVegaVersion(manifest, '0.3.0'));
  assert.throws(
    () => assertMinVegaVersion(manifest, '0.1.9'),
    /Pack future-guard requires svega >= 0\.2\.0 \(running 0\.1\.9\)\. Upgrade @sendatz\/vega\./,
  );

  assert.doesNotThrow(() => mergePolicyPacks([{ manifest, source: 'file:pack' }], { currentVersion: '0.2.0' }));
  assert.throws(
    () => mergePolicyPacks([{ manifest, source: 'file:pack' }], { currentVersion: '0.2.0-rc.1' }),
    /Pack future-guard requires svega >= 0\.2\.0/,
  );
});

test('migratePackManifest renames legacy schemaVersion, adds project match.repos, and refuses future versions', () => {
  assert.throws(() => migratePackManifest(null), /must be an object/);
  assert.throws(() => migratePackManifest([]), /must be an object/);
  assert.throws(() => migratePackManifest({ version: 0, id: 'p', name: 'P', scope: 'team' }), /Invalid pack manifest version/);
  assert.throws(() => migratePackManifest({ version: '1', id: 'p', name: 'P', scope: 'team' }), /Invalid pack manifest version/);
  assert.throws(
    () => migratePackManifest({ version: 99, id: 'future', name: 'Future', scope: 'team' }),
    /Pack manifest version 99 is newer than this svega supports \(1\)\. Upgrade @sendatz\/vega\./,
  );

  const legacy = migratePackManifest(
    {
      schemaVersion: 1,
      id: 'acme-web',
      name: 'Acme Web',
      scope: 'project',
    },
    { repoIdentity: 'acme/web' },
  );
  assert.equal(legacy.changed, true);
  assert.equal(legacy.fromVersion, 1);
  assert.equal(legacy.toVersion, 1);
  assert.deepEqual(legacy.changes, [
    'Renamed legacy schemaVersion to version',
    'Added match.repos: ["acme/web"] for project pack',
  ]);
  assert.equal(legacy.manifest.version, 1);
  assert.deepEqual(legacy.manifest.match, { repos: ['acme/web'] });

  const alreadyCurrent = migratePackManifest(legacy.manifest, { repoIdentity: 'acme/web' });
  assert.equal(alreadyCurrent.changed, false);
  assert.deepEqual(alreadyCurrent.changes, []);

  const teamPack = migratePackManifest(
    { version: 1, id: 'acme-team', name: 'Acme Team', scope: 'team' },
    { repoIdentity: 'acme/web' },
  );
  assert.equal(teamPack.changed, false);
  assert.equal(teamPack.manifest.match, undefined);
});

test('diagnosePackUpgrade emits deterministic findings for pin, version, schema, match, and bootstrap drift', () => {
  const registration: PackRegistration = {
    id: 'demo-project',
    source: '/packs/demo-project',
    scope: 'project',
    sha256: 'a'.repeat(64),
    addedAt: '2026-01-01T00:00:00.000Z',
  };
  const manifest: PolicyPackManifest = {
    version: 1,
    minVegaVersion: '99.0.0',
    id: 'demo-project',
    name: 'Demo Project',
    scope: 'project',
  };
  const proposal: BootstrapProposal = {
    version: 1,
    packId: 'demo-project',
    repo: { org: 'acme', name: 'demo', matchRepos: ['acme/demo'] },
    items: [
      {
        kind: 'verify-surface',
        id: 'verify-surface:cli',
        sourceFile: 'package.json',
        reason: 'CLI surface',
        tier: 'auto',
        disposition: 'new',
        executes: true,
        value: { kind: 'cli', launch: 'node ./bin/demo', smoke: 'node ./bin/demo --help' },
      },
      {
        kind: 'protected-path',
        id: 'protected-path:migrations',
        sourceFile: 'migrations',
        reason: 'Review only',
        tier: 'review',
        disposition: 'new',
        executes: false,
        value: { id: 'migrations', pattern: 'migrations', reason: 'Append-only', suggestedCommand: 'svega pack explain' },
      },
    ],
    instructionCandidates: [],
    warnings: [],
  };

  const findings = diagnosePackUpgrade({
    registration,
    isLocalExternal: true,
    rawManifest: { schemaVersion: 1, minVegaVersion: '99.0.0', id: 'demo-project', name: 'Demo Project', scope: 'project' },
    manifest,
    currentVersion: '0.2.0',
    repoIdentity: 'acme/demo',
    bootstrapProposal: proposal,
    bootstrapState: { version: 1, packId: 'demo-project', bootstrapVersion: '0.1.0', applied: {} },
  });
  assert.deepEqual(
    findings.map(({ code, severity, autoFixable }) => ({ code, severity, autoFixable })),
    [
      { code: 'pack-schema-outdated', severity: 'warn', autoFixable: true },
      { code: 'pack-min-version-unsatisfied', severity: 'error', autoFixable: false },
      { code: 'pack-missing-match', severity: 'warn', autoFixable: true },
      { code: 'pack-bootstrap-drift', severity: 'warn', autoFixable: true },
    ],
  );

  const pinFindings = diagnosePackUpgrade({
    registration,
    isLocalExternal: true,
    pinMismatchError: 'SHA-256 mismatch for pack demo-project',
    currentVersion: '0.2.0',
  });
  assert.equal(pinFindings.length, 1);
  assert.equal(pinFindings[0]?.code, 'pack-pin-mismatch');
  assert.equal(pinFindings[0]?.severity, 'error');
  assert.equal(pinFindings[0]?.autoFixable, false);
  assert.equal(pinFindings[0]?.fixCommand, 'svega pack sync --force');
});
