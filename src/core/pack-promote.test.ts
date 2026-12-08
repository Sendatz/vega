import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { PolicyPackManifest } from '../types.js';
import { promotePolicyPack } from './pack-promote.js';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'svega-promote-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sampleProjectPack: PolicyPackManifest = {
  version: 1,
  id: 'acme-widgets',
  name: 'acme/widgets project policy',
  scope: 'project',
  match: { repos: ['acme/widgets'] },
  guard: {
    protectedPaths: [{
      id: 'ci-workflows',
      pattern: '.github/workflows',
      reason: 'Protect CI',
      suggestedCommand: 'svega pack explain',
      enforce: 'locked',
    }],
  },
  filePatternChecks: [{
    id: 'no-urlsearchparams',
    pattern: 'URLSearchParams',
    files: '*.js',
    reason: 'Encodes spaces as +',
    enforce: 'locked',
  }],
  checks: [{ id: 'lint', command: 'npm run lint', parser: 'exit-code', ratchetMode: 'baseline-fingerprint' }],
  tests: { unit: { command: 'npm test' } },
  verify: { targets: [{ kind: 'cli', startCommand: 'node ./bin/w', checkInstructions: 'node ./bin/w --help' }] },
  reviewCriteria: [{ id: 'pr-tests', title: 'Tests', description: 'Tests', severity: 'advisory', enforce: 'default' }],
};

test('promotePolicyPack promotes to team preserving executables, enforce values, and match.repos', () => {
  const result = promotePolicyPack(sampleProjectPack, {
    to: 'team',
    matchOrgs: [],
    matchRepos: ['acme/gadgets'],
    keepExecutables: false,
  });

  assert.equal(result.manifest.id, 'acme-widgets-team');
  assert.equal(result.manifest.scope, 'team');
  assert.deepEqual(result.manifest.match, { repos: ['acme/widgets', 'acme/gadgets'] });
  assert.equal(result.manifest.checks?.length, 1);
  assert.equal(result.manifest.tests?.unit?.command, 'npm test');
  assert.equal(result.manifest.verify?.targets?.length, 1);
  assert.equal(result.manifest.guard?.protectedPaths?.[0]?.enforce, 'locked');
  assert.equal(result.manifest.filePatternChecks?.[0]?.id, 'no-urlsearchparams');
  assert.equal(result.manifest.minVegaVersion, '0.2.0');
  assert.deepEqual(result.dropped, []);

  const orgSelected = promotePolicyPack(sampleProjectPack, {
    to: 'team',
    id: 'team-custom',
    matchOrgs: ['acme'],
    matchRepos: [],
    keepExecutables: false,
  });
  assert.equal(orgSelected.manifest.id, 'team-custom');
  assert.deepEqual(orgSelected.manifest.match, { orgs: ['acme'] });
});

test('promotePolicyPack promotes to org deriving org, dropping executables by default, and supporting --keep-executables', () => {
  const result = promotePolicyPack(sampleProjectPack, {
    to: 'org',
    matchOrgs: [],
    matchRepos: [],
    keepExecutables: false,
  });

  assert.equal(result.manifest.id, 'acme-widgets-org');
  assert.equal(result.manifest.scope, 'org');
  assert.deepEqual(result.manifest.match, { orgs: ['acme'] });
  assert.equal(result.manifest.checks, undefined);
  assert.equal(result.manifest.tests, undefined);
  assert.equal(result.manifest.verify, undefined);
  assert.deepEqual(result.dropped, ['checks', 'tests', 'verify']);
  assert.equal(result.manifest.guard?.protectedPaths?.length, 1);
  assert.equal(result.manifest.reviewCriteria?.length, 1);

  const kept = promotePolicyPack(sampleProjectPack, {
    to: 'org',
    matchOrgs: [],
    matchRepos: [],
    keepExecutables: true,
  });
  assert.equal(kept.manifest.checks?.length, 1);
  assert.equal(kept.manifest.tests?.unit?.command, 'npm test');
  assert.deepEqual(kept.dropped, []);
});

test('promotePolicyPack refuses empty match selectors', () => {
  const nameOnlyPack: PolicyPackManifest = {
    ...sampleProjectPack,
    match: { repos: ['widgets'] },
  };
  assert.throws(
    () => promotePolicyPack(nameOnlyPack, { to: 'org', matchOrgs: [], matchRepos: [], keepExecutables: false }),
    /Promoted pack needs a match selector/,
  );

  const noMatchPack: PolicyPackManifest = {
    version: 1, id: 'bare', name: 'Bare', scope: 'project',
  };
  assert.throws(
    () => promotePolicyPack(noMatchPack, { to: 'team', matchOrgs: [], matchRepos: [], keepExecutables: false }),
    /Promoted pack needs a match selector/,
  );
});

test('promotePolicyPack refuses home-directory paths and validates pack-relative assets', (t) => {
  const macPath = '/' + ['Users', 'alice', 'scripts', 'lint.sh'].join('/');
  const withMacHome: PolicyPackManifest = {
    ...sampleProjectPack,
    checks: [{ id: 'lint', command: macPath }],
  };
  assert.throws(
    () => promotePolicyPack(withMacHome, { to: 'team', matchOrgs: [], matchRepos: [], keepExecutables: false }),
    /checks\[0\]\.command.*home-directory path/,
  );

  const withLinuxHome: PolicyPackManifest = {
    ...sampleProjectPack,
    checks: [{ id: 'lint', command: '/home/bob/bin/check' }],
  };
  assert.throws(
    () => promotePolicyPack(withLinuxHome, { to: 'team', matchOrgs: [], matchRepos: [], keepExecutables: false }),
    /checks\[0\]\.command.*home-directory path/,
  );

  const withWindowsHome: PolicyPackManifest = {
    ...sampleProjectPack,
    checks: [{ id: 'lint', command: 'C:\\Users\\carol\\lint.cmd' }],
  };
  assert.throws(
    () => promotePolicyPack(withWindowsHome, { to: 'team', matchOrgs: [], matchRepos: [], keepExecutables: false }),
    /checks\[0\]\.command.*home-directory path/,
  );

  const packDir = tempDir(t);
  mkdirSync(join(packDir, 'skills'), { recursive: true });
  writeFileSync(join(packDir, 'skills', 'verify.md'), '# verify\n');

  const okAssetPack: PolicyPackManifest = {
    ...sampleProjectPack,
    skills: [{ id: 'verify-cli', path: 'skills/verify.md', stage: 'any' }],
  };
  const promoted = promotePolicyPack(okAssetPack, {
    to: 'team', matchOrgs: [], matchRepos: [], keepExecutables: false, packDir,
  });
  assert.equal(promoted.manifest.skills?.[0]?.path, 'skills/verify.md');

  const missingAssetPack: PolicyPackManifest = {
    ...sampleProjectPack,
    skills: [{ id: 'verify-cli', path: 'skills/missing.md', stage: 'any' }],
  };
  assert.throws(
    () => promotePolicyPack(missingAssetPack, {
      to: 'team', matchOrgs: [], matchRepos: [], keepExecutables: false, packDir,
    }),
    /skills\[0\]\.path.*does not exist/,
  );

  const absoluteAssetPack: PolicyPackManifest = {
    ...sampleProjectPack,
    verify: { config: '/opt/playwright.config.ts' },
  };
  assert.throws(
    () => promotePolicyPack(absoluteAssetPack, {
      to: 'team', matchOrgs: [], matchRepos: [], keepExecutables: false, packDir,
    }),
    /verify\.config.*pack-relative/,
  );
});

test('promotePolicyPack emits minVegaVersion 0.2.0 only when promoted manifest uses 0.2 features and preserves higher versions', () => {
  const v01OnlyPack: PolicyPackManifest = {
    version: 1,
    id: 'v01-pack',
    name: 'v0.1 pack',
    scope: 'project',
    match: { repos: ['acme/widgets'] },
    checks: [{ id: 'lint', command: 'npm run lint' }],
    guard: {
      protectedPaths: [{
        id: 'ci-workflows',
        pattern: '.github/workflows',
        reason: 'Protect CI',
        suggestedCommand: 'svega pack explain',
      }],
    },
  };
  const v01Team = promotePolicyPack(v01OnlyPack, {
    to: 'team', matchOrgs: [], matchRepos: [], keepExecutables: false,
  });
  assert.equal(v01Team.manifest.minVegaVersion, undefined);

  const verifyTargetsOnly: PolicyPackManifest = {
    ...v01OnlyPack,
    verify: { targets: [{ kind: 'cli', startCommand: 'node ./bin/w', checkInstructions: 'node ./bin/w --help' }] },
  };
  const orgDropsVerify = promotePolicyPack(verifyTargetsOnly, {
    to: 'org', matchOrgs: [], matchRepos: [], keepExecutables: false,
  });
  assert.equal(orgDropsVerify.manifest.verify, undefined);
  assert.equal(orgDropsVerify.manifest.minVegaVersion, undefined);

  const teamKeepsVerify = promotePolicyPack(verifyTargetsOnly, {
    to: 'team', matchOrgs: [], matchRepos: [], keepExecutables: false,
  });
  assert.equal(teamKeepsVerify.manifest.minVegaVersion, '0.2.0');

  const reviewRequired: PolicyPackManifest = {
    ...v01OnlyPack,
    guard: { requirePassingReview: { enabled: true, enforce: 'locked', branches: ['main'] } },
  };
  const orgReview = promotePolicyPack(reviewRequired, {
    to: 'org', matchOrgs: [], matchRepos: [], keepExecutables: false,
  });
  assert.equal(orgReview.manifest.minVegaVersion, '0.2.0');

  const higherFloor = promotePolicyPack(
    { ...reviewRequired, minVegaVersion: '0.3.0' },
    { to: 'org', matchOrgs: [], matchRepos: [], keepExecutables: false },
  );
  assert.equal(higherFloor.manifest.minVegaVersion, '0.3.0');

  const lowerFloor = promotePolicyPack(
    { ...reviewRequired, minVegaVersion: '0.1.5' },
    { to: 'org', matchOrgs: [], matchRepos: [], keepExecutables: false },
  );
  assert.equal(lowerFloor.manifest.minVegaVersion, '0.2.0');
});
