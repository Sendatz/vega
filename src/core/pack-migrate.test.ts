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
        value: { kind: 'cli', startCommand: 'node ./bin/demo', checkInstructions: 'node ./bin/demo --help' },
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
  assert.equal(pinFindings[0]?.fixCommand, 'svega pack sync --update-all-checksums');
});

test('migratePackManifest normalizes all three prerelease aliases, stays idempotent, and rejects conflicts', () => {
  const prerelease = {
    version: 1,
    id: 'acme-prerelease',
    name: 'Acme Prerelease',
    scope: 'team',
    guard: {
      requireLandingVerdict: { enabled: true, enforce: 'locked', branches: ['main'] },
      patternChecks: [{ id: 'no-eval', pattern: 'eval(', reason: 'Avoid eval' }],
    },
    verify: {
      surfaces: [{ kind: 'cli', launch: 'node ./bin/app', smoke: 'node ./bin/app --help', skill: 'verify-cli' }],
    },
  };

  const migrated = migratePackManifest(prerelease);
  assert.equal(migrated.changed, true);
  assert.deepEqual(migrated.changes, [
    'Renamed guard.requireLandingVerdict to guard.requirePassingReview',
    'Moved guard.patternChecks to filePatternChecks',
    'Renamed verify.surfaces to verify.targets',
    'Renamed verify.targets[].launch to startCommand',
    'Renamed verify.targets[].smoke to checkInstructions',
  ]);
  assert.deepEqual(migrated.manifest.guard, {
    requirePassingReview: { enabled: true, enforce: 'locked', branches: ['main'] },
  });
  assert.deepEqual(migrated.manifest.filePatternChecks, [
    { id: 'no-eval', pattern: 'eval(', reason: 'Avoid eval' },
  ]);
  assert.deepEqual(migrated.manifest.verify, {
    targets: [{
      kind: 'cli',
      startCommand: 'node ./bin/app',
      checkInstructions: 'node ./bin/app --help',
      skill: 'verify-cli',
    }],
  });

  const rerun = migratePackManifest(migrated.manifest);
  assert.equal(rerun.changed, false);
  assert.deepEqual(rerun.changes, []);
  assert.deepEqual(rerun.manifest, migrated.manifest);

  const patternOnly = migratePackManifest({
    version: 1,
    id: 'pattern-only',
    name: 'Pattern Only',
    scope: 'team',
    guard: {
      patternChecks: [{ id: 'no-todo', pattern: 'FIXME', reason: 'Fix before merge' }],
    },
  });
  assert.equal(patternOnly.changed, true);
  assert.equal(patternOnly.manifest.guard, undefined);
  assert.equal(patternOnly.manifest.filePatternChecks?.length, 1);
  assert.equal(migratePackManifest(patternOnly.manifest).changed, false);

  assert.throws(
    () => migratePackManifest({
      version: 1, id: 'c1', name: 'C1', scope: 'team',
      filePatternChecks: [{ id: 'a', pattern: 'A', reason: 'A' }],
      guard: { patternChecks: [{ id: 'b', pattern: 'B', reason: 'B' }] },
    }),
    /pack\.filePatternChecks.*pack\.guard\.patternChecks/,
  );
  assert.throws(
    () => migratePackManifest({
      version: 1, id: 'c2', name: 'C2', scope: 'team',
      guard: {
        requirePassingReview: { enabled: true },
        requireLandingVerdict: { enabled: false },
      },
    }),
    /pack\.guard\.requirePassingReview.*pack\.guard\.requireLandingVerdict/,
  );
  assert.throws(
    () => migratePackManifest({
      version: 1, id: 'c3', name: 'C3', scope: 'team',
      verify: {
        targets: [{ kind: 'cli', startCommand: 'node a' }],
        surfaces: [{ kind: 'cli', launch: 'node b' }],
      },
    }),
    /pack\.verify\.targets.*pack\.verify\.surfaces/,
  );
  assert.throws(
    () => migratePackManifest({
      version: 1, id: 'c4', name: 'C4', scope: 'team',
      verify: {
        targets: [{ kind: 'cli', startCommand: 'node a', launch: 'node b' }],
      },
    }),
    /pack\.verify\.targets\[0\]\.startCommand.*pack\.verify\.targets\[0\]\.launch/,
  );
  assert.throws(
    () => migratePackManifest({
      version: 1, id: 'c5', name: 'C5', scope: 'team',
      verify: {
        targets: [{ kind: 'cli', checkInstructions: 'GET /', smoke: 'GET /health' }],
      },
    }),
    /pack\.verify\.targets\[0\]\.checkInstructions.*pack\.verify\.targets\[0\]\.smoke/,
  );

  const aliasFindings = diagnosePackUpgrade({
    registration: {
      id: 'acme-prerelease',
      source: '/packs/acme-prerelease',
      scope: 'team',
      sha256: 'c'.repeat(64),
      addedAt: '2026-01-01T00:00:00.000Z',
    },
    isLocalExternal: true,
    rawManifest: prerelease,
    manifest: migrated.manifest,
    currentVersion: '0.2.0',
  });
  assert.equal(aliasFindings.length, 1);
  assert.equal(aliasFindings[0]?.code, 'pack-schema-outdated');
  assert.equal(aliasFindings[0]?.autoFixable, true);
  assert.match(aliasFindings[0]?.message ?? '', /guard\.requireLandingVerdict/);
});

test('diagnosePackUpgrade separates pack-schema-future from minVegaVersion and respects empty bootstrapWritten semantic delta', () => {
  const registration: PackRegistration = {
    id: 'future-schema-pack',
    source: '/packs/future-schema-pack',
    scope: 'team',
    sha256: 'd'.repeat(64),
    addedAt: '2026-01-01T00:00:00.000Z',
  };
  const futureFindings = diagnosePackUpgrade({
    registration,
    isLocalExternal: true,
    rawManifest: { version: 99, id: 'future-schema-pack', name: 'Future', scope: 'team' },
    currentVersion: '0.3.0',
  });
  assert.equal(futureFindings.length, 1);
  assert.equal(futureFindings[0]?.code, 'pack-schema-future');
  assert.equal(futureFindings[0]?.severity, 'error');
  assert.equal(futureFindings[0]?.autoFixable, false);

  const zeroDeltaFindings = diagnosePackUpgrade({
    registration: { ...registration, id: 'zero-delta', scope: 'project' },
    isLocalExternal: true,
    rawManifest: { version: 1, id: 'zero-delta', name: 'Zero Delta', scope: 'project', match: { repos: ['acme/app'] } },
    manifest: { version: 1, id: 'zero-delta', name: 'Zero Delta', scope: 'project', match: { repos: ['acme/app'] } },
    currentVersion: '0.3.0',
    bootstrapProposal: {
      version: 1,
      packId: 'zero-delta',
      repo: { org: 'acme', name: 'app', matchRepos: ['acme/app'] },
      items: [
        {
          kind: 'verify-surface',
          id: 'verify-surface:cli',
          sourceFile: 'package.json',
          reason: 'CLI surface',
          tier: 'auto',
          disposition: 'new',
          executes: true,
          value: { kind: 'cli', startCommand: 'node ./bin/app', checkInstructions: 'node ./bin/app --help' },
        },
      ],
      instructionCandidates: [],
      warnings: [],
    },
    bootstrapWritten: [],
  });
  assert.deepEqual(zeroDeltaFindings, []);
});
