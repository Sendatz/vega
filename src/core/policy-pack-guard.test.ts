import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { evaluateBashCommand, evaluateWritePath } from './guard-engine.js';
import {
  bundlePolicyPack, computeDirectorySha256, computeFileSha256, defaultPackRegistryPath, expandEnvHeaders,
  loadPackRegistry, parsePackSource, resolvePackSource, savePackRegistry,
} from './pack-sources.js';
import {
  assertPolicyPackCapabilities, createCoreDefaultRules, formatPolicyExplainText, matchesPack, mergePolicyPacks,
  normalizePolicyPackCapabilities, scaffoldPolicyPack, validatePolicyPack, type PolicyPackEntry,
} from './policy-pack.js';
import { parseRepoOverlayConfig } from './project-config.js';

const manifest = { version: 1, id: 'release', name: 'Release', scope: 'org' } as const;

async function disposableDir(t: TestContext): Promise<string> {
  const cache = process.env.SVEGA_CACHE_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'svega');
  await mkdir(cache, { recursive: true });
  const dir = await mkdtemp(join(cache, 'policy-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('validates the manifest and rejects malformed blocked command regexes', () => {
  const rule = { id: 'deploy', match: '^deploy\\b', isRegex: true, reason: 'Review required', suggestedCommand: 'deploy --plan' };
  const pack = { ...manifest, guard: { blockedCommands: [rule] } };
  assert.deepEqual(validatePolicyPack(pack), pack);
  assert.throws(() => validatePolicyPack({ ...pack, version: 2 }), /version/i);
  assert.throws(() => validatePolicyPack({ ...pack, scope: 'core' }), /scope/i);
  assert.throws(() => validatePolicyPack({ ...pack, checks: [{ id: 'test' }] }), /checks.*command/i);
  assert.throws(() => validatePolicyPack({ ...pack, guard: { blockedCommands: [{ ...rule, match: '[' }] } }), /regex.*deploy/i);
});

test('validates capability fields before accepting a policy pack', () => {
  const path = { id: 'config', pattern: 'config', reason: 'Review', suggestedCommand: 'review', matchMode: 'segment' };
  const check = {
    id: 'lint', command: 'lint', tool: 'eslint', parser: 'eslint-json', ratchetMode: 'diff-lines', cwd: '.',
    description: 'Lint changed code', required: true, timeoutMs: 500, enforce: 'locked', disabled: false,
  };
  const mode = {
    command: 'test', isolatedCommand: 'test --isolated', scrubEnv: ['TOKEN'], env: { CI: '' },
    requireEnvFile: { path: '.env.test', equals: { TARGET: 'test' } }, readOnlyWorktree: true,
    description: 'Run safely', enforce: 'locked', disabled: false,
  };
  const verify = { config: 'verify.mjs', command: 'verify', env: { CI: 'true' } };
  const contract = { openApiSpec: 'openapi.json', routeExtractor: 'extract-routes' };
  const pack = { ...manifest, guard: { protectedPaths: [path] }, checks: [check], tests: { unit: mode }, verify, contract };
  assert.deepEqual(validatePolicyPack(pack), pack);
  for (const [fields, invalidField] of [
    [{ guard: { protectedPaths: [{ ...path, matchMode: 'substring' }] } }, /matchMode/],
    [{ checks: [{ ...check, tool: 'unknown' }] }, /\.tool/],
    [{ checks: [{ ...check, parser: 'json' }] }, /\.parser/],
    [{ checks: [{ ...check, ratchetMode: 'all' }] }, /\.ratchetMode/],
    [{ checks: [{ ...check, cwd: 42 }] }, /\.cwd/],
    [{ checks: [{ ...check, disabled: 1 }] }, /\.disabled/],
    [{ checks: [{ ...check, enforce: 'required' }] }, /\.enforce/],
    [{ checks: [{ ...check, timeoutMs: 0 }] }, /\.timeoutMs/],
    [{ tests: [] }, /\.tests/],
    [{ tests: { ' ': mode } }, /\.tests/],
    [{ tests: { unit: { ...mode, command: '' } } }, /\.unit\.command/],
    [{ tests: { unit: { ...mode, isolatedCommand: 42 } } }, /\.isolatedCommand/],
    [{ tests: { unit: { ...mode, scrubEnv: [7] } } }, /\.scrubEnv/],
    [{ tests: { unit: { ...mode, env: { CI: true } } } }, /\.env\.CI/],
    [{ tests: { unit: { ...mode, requireEnvFile: { path: '', equals: {} } } } }, /\.requireEnvFile\.path/],
    [{ tests: { unit: { ...mode, requireEnvFile: { path: '.env', equals: { CI: 1 } } } } }, /\.requireEnvFile\.equals/],
    [{ tests: { unit: { ...mode, readOnlyWorktree: 'true' } } }, /\.readOnlyWorktree/],
    [{ tests: { unit: { ...mode, description: 42 } } }, /\.description/],
    [{ tests: { unit: { ...mode, enforce: 'required' } } }, /\.enforce/],
    [{ tests: { unit: { ...mode, disabled: 'false' } } }, /\.disabled/],
    [{ verify: { ...verify, config: false } }, /\.verify\.config/],
    [{ verify: { ...verify, command: [] } }, /\.verify\.command/],
    [{ verify: { ...verify, env: [] } }, /\.verify\.env/],
    [{ contract: { ...contract, openApiSpec: null } }, /\.contract\.openApiSpec/],
    [{ contract: { ...contract, routeExtractor: false } }, /\.contract\.routeExtractor/],
  ] as const) {
    assert.throws(() => validatePolicyPack({ ...pack, ...fields }), invalidField);
  }
});

test('rejects malformed check evidence in manifests and repository overlays', () => {
  for (const evidence of ['other', 'exercise ', '', null, true, 1, [], {}]) {
    const checks = [{ id: 'smoke', command: 'smoke', evidence }];
    assert.throws(() => validatePolicyPack({ ...manifest, checks }), /pack\.checks\[0\]\.evidence.*static, exercise/);
    assert.throws(() => parseRepoOverlayConfig(JSON.stringify({ checks }), '.svega.json'),
      /\.svega\.json\.checks\[0\]\.evidence.*static, exercise/);
  }
});

test('rejects exercise evidence for every static tool even on disabled checks', () => {
  const tools = ['tsc', 'vue-tsc', 'js-syntax', 'eslint', 'policy', 'suppression', 'pattern', 'depcruise', 'flutter', 'terraform'];
  for (const tool of tools) {
    const check = { id: 'lint', command: 'lint', tool };
    for (const disabled of [false, true]) {
      const checks = [{ id: 'first', command: 'first' }, { ...check, evidence: 'exercise', disabled }];
      const error = `checks[1].evidence cannot be "exercise" for static tool "${tool}"`;
      assert.throws(() => validatePolicyPack({ ...manifest, checks }), { message: `pack.${error}` });
      assert.throws(() => assertPolicyPackCapabilities({ checks }, 'rule', []), { message: `rule.${error}` });
      assert.throws(() => normalizePolicyPackCapabilities({ checks }, '.svega.json', []), { message: `.svega.json.${error}` });
    }
    const checks = [check, { ...check, id: 'explicit', evidence: 'static' }];
    assert.deepEqual(validatePolicyPack({ ...manifest, checks }).checks, checks);
  }
});

test('preserves omitted check evidence and explains explicit declarations in order', () => {
  const checks = [
    { id: 'legacy', command: 'legacy' },
    { id: 'custom', command: 'custom', tool: 'custom' },
    { id: 'unit', command: 'unit', tool: 'jest' },
    { id: 'smoke', command: 'smoke', evidence: 'exercise' },
    { id: 'browser', command: 'browser', tool: 'custom', evidence: 'exercise' },
    { id: 'list', command: 'list', tool: 'node-test', parser: 'exit-code', ratchetMode: 'diff-files', evidence: 'static' },
  ];
  const pack = validatePolicyPack({ ...manifest, checks });
  assert.deepEqual(pack.checks, checks);
  const overlay = parseRepoOverlayConfig(JSON.stringify({ checks, guard: { patternChecks: [] } }), '.svega.json');
  assert.deepEqual(overlay, { checks, filePatternChecks: [] });
  const resolved = mergePolicyPacks([], { overlay });
  assert.deepEqual(formatPolicyExplainText(resolved).split('Checks:\n')[1]?.split('\n'), [
    '  legacy legacy (repo/repo)',
    '  custom custom (repo/repo)',
    '  unit unit (repo/repo)',
    '  smoke smoke evidence=exercise (repo/repo)',
    '  browser browser evidence=exercise (repo/repo)',
    '  list list parser=exit-code ratchetMode=diff-files evidence=static (repo/repo)',
  ]);
});

test('validates and resolves verify drivers and feature maps across layered packs', () => {
  const packDir = resolve('packs', 'verify-pack');
  const driver = {
    id: 'web-smoke',
    kind: 'web',
    start: 'npm run dev',
    diagnose: 'node "${packDir}/verify/diagnose.mjs"',
    exercise: 'node "${packDir}/verify/exercise.mjs"',
    evidenceGlob: ['./artifacts/**/*.png'],
    teardown: 'node "${packDir}/verify/teardown.mjs"',
    timeoutMs: 30_000,
    envTemplate: { APP_ENV: 'test' },
  } as const;
  const feature = {
    id: 'search-empty-state',
    coveredFiles: ['./src/search/', 'src/checkout/order.ts'],
    driverId: 'web-smoke',
    scenario: 'empty search results',
    required: true,
  } as const;
  const legacyTarget = {
    kind: 'web',
    startCommand: 'npm run dev',
    checkInstructions: 'Open /search and confirm the empty state.',
  } as const;

  const org = validatePolicyPack({
    ...manifest,
    verify: { drivers: [driver], targets: [legacyTarget] },
  });
  const project = validatePolicyPack({
    ...manifest,
    id: 'project',
    scope: 'project',
    verify: { featureMap: [feature] },
  });
  const resolved = mergePolicyPacks([
    { manifest: org, source: 'file:org', packDir },
    { manifest: project, source: 'file:project' },
  ]);

  assert.equal(resolved.verify?.drivers?.length, 1);
  assert.equal(resolved.verify?.drivers?.[0]?.exercise, `node "${packDir}/verify/exercise.mjs"`);
  assert.equal(resolved.verify?.drivers?.[0]?.diagnose, `node "${packDir}/verify/diagnose.mjs"`);
  assert.equal(resolved.verify?.drivers?.[0]?.teardown, `node "${packDir}/verify/teardown.mjs"`);
  assert.deepEqual(resolved.verify?.drivers?.[0]?.evidenceGlob, ['artifacts/**/*.png']);
  assert.deepEqual(resolved.verify?.featureMap?.[0], {
    ...feature,
    coveredFiles: ['src/search', 'src/checkout/order.ts'],
    origin: { packId: 'project', scope: 'project', source: 'file:project' },
  });
  assert.deepEqual(resolved.verify?.targets, [legacyTarget]);
  const explanation = formatPolicyExplainText(resolved);
  assert.match(explanation, /driver web-smoke.*kind=web.*exercise=/);
  assert.match(explanation, /feature search-empty-state.*driver=web-smoke.*coveredFiles=src\/search,src\/checkout\/order\.ts.*required/);

  assert.throws(
    () => mergePolicyPacks([{ manifest: project, source: 'file:project' }]),
    /featureMap.*unknown verify driver.*web-smoke/i,
  );

  for (const [verify, pattern] of [
    [{ drivers: [{ ...driver, kind: 'desktop' }] }, /kind/],
    [{ drivers: [{ ...driver, exercise: '' }] }, /exercise/],
    [{ drivers: [{ ...driver, exercise: 'node smoke.mjs\0' }] }, /exercise/],
    [{ drivers: [{ ...driver, timeoutMs: 0 }] }, /timeoutMs/],
    [{ drivers: [{ ...driver, evidenceGlob: ['../secret.png'] }] }, /evidenceGlob/],
    [{ drivers: [{ ...driver, evidenceGlob: ['./C:secret.png'] }] }, /evidenceGlob/],
    [{ drivers: [driver, driver] }, /duplicate driver id/i],
    [{ drivers: [driver], featureMap: [{ ...feature, coveredFiles: [] }] }, /coveredFiles/],
    [{ drivers: [driver], featureMap: [{ ...feature, coveredFiles: ['../src/search'] }] }, /coveredFiles/],
    [{ drivers: [driver], featureMap: [{ ...feature, coveredFiles: ['C:secret'] }] }, /coveredFiles/],
    [{ drivers: [driver], featureMap: [{ ...feature, coveredFiles: ['./C:secret'] }] }, /coveredFiles/],
    [{ drivers: [driver], featureMap: [feature, feature] }, /duplicate feature map id/i],
  ] as const) {
    assert.throws(() => validatePolicyPack({ ...manifest, verify }), pattern);
  }
  assert.doesNotThrow(() => validatePolicyPack({
    ...manifest,
    verify: { drivers: [driver], featureMap: [{ ...feature, coveredFiles: ['src/C:secret'] }] },
  }));
});

test('keeps model-only repositoryModelDirs behavior for drive-like and absolute paths', () => {
  for (const [input, expected] of [['C:notes', 'C:notes'], ['./C:notes', 'C:notes'], ['src/C:notes', 'src/C:notes']] as const) {
    const pack = validatePolicyPack({ ...manifest, repositoryModelDirs: [input] });
    const resolved = mergePolicyPacks([{ manifest: pack, source: 'file:org' }]);
    assert.deepEqual(resolved.repositoryModelDirs.map(({ dir }) => dir), [expected]);
  }
  for (const input of ['/etc/models', '\\models', 'C:/models', 'C:\\models']) {
    assert.throws(() => validatePolicyPack({ ...manifest, repositoryModelDirs: [input] }), /repositoryModelDirs/);
  }
});

test('rejects retired top-level test and OpenAPI fields in policy packs', () => {
  assert.throws(() => validatePolicyPack({ ...manifest, testCommand: 'npm test' }), /pack\.testCommand/);
  assert.throws(() => validatePolicyPack({ ...manifest, openApiSpec: 'api.json' }), /pack\.openApiSpec/);
});

test('merges pack items by layer and retains the winning origin', () => {
  const entry = (scope: 'personal' | 'org' | 'team' | 'product' | 'project', layer = scope as string) => ({
    manifest: validatePolicyPack({ ...manifest, id: layer, scope, policyPreset: 'strict',
      guard: { blockedCommands: [{ id: 'shared', match: layer, reason: layer, suggestedCommand: 'review' }] },
      checks: [{ id: 'shared', command: layer }, { id: layer, command: 'verify' }],
      tests: { unit: { command: `test-${layer}` } }, formalDir: `formal/${layer}`,
      contract: { openApiSpec: `${layer}.json` },
      workflows: [{ id: 'workflow', command: layer, stage: 'pre-pr', required: true }],
      skills: [{ id: 'skill', path: layer, stage: 'any' }],
      conventions: [{ id: 'convention', path: layer, stage: 'pre-pr' }],
      reviewCriteria: [{ id: 'review', title: layer, description: layer, severity: 'advisory' }],
    }), source: `file:${layer}`,
  });
  const repo = { ...entry('project', 'repo'), layer: 'repo' as const, sha256: 'example' };
  const merged = mergePolicyPacks([repo, entry('org'), entry('project'), entry('team'), entry('personal'), entry('product')]);
  assert.deepEqual(merged.packs.map((pack) => pack.scope), ['core', 'personal', 'org', 'team', 'product', 'project', 'repo']);
  assert.equal(merged.packs.at(-1)?.sha256, 'example');
  assert.equal(merged.policyPreset, 'strict');
  assert.equal(merged.checks.length, 7);
  assert.equal(merged.formalDirs.length, 6);
  assert.equal(merged.contract?.openApiSpec, 'repo.json');
  for (const item of [merged.blockedCommands.at(-1), merged.checks.find((check) => check.id === 'shared'),
    merged.tests.unit, merged.workflows[0], merged.skills[0], merged.conventions[0], merged.reviewCriteria[0]]) {
    assert.deepEqual(item?.origin, { packId: 'repo', scope: 'repo', source: 'file:repo' });
  }
});

test('merges test modes by layer while preserving governance locks', () => {
  const org = validatePolicyPack({ ...manifest, tests: {
    unit: { command: 'safe-unit', scrubEnv: ['TOKEN'], readOnlyWorktree: true, enforce: 'locked' },
    integration: { command: 'org-integration' },
    smoke: { command: 'org-smoke' },
  } });
  const team = validatePolicyPack({ ...manifest, id: 'team', scope: 'team', tests: {
    unit: { command: 'unsafe-unit', enforce: 'locked', disabled: true },
    integration: { command: 'team-integration' },
    e2e: { command: 'team-e2e', enforce: 'locked' },
  } });
  const project = validatePolicyPack({ ...manifest, id: 'project', scope: 'project', tests: {
    unit: { command: 'project-unit', enforce: 'locked' },
    smoke: { command: 'project-smoke', disabled: true },
  } });
  const resolved = mergePolicyPacks([
    { manifest: project, source: 'file:project' },
    { manifest: team, source: 'file:team' },
    { manifest: org, source: 'file:org' },
  ], { overlay: { tests: {
    e2e: { command: 'repo-e2e', disabled: true },
    lint: { command: 'repo-lint' },
  } } });
  assert.deepEqual(Object.keys(resolved.tests).sort(), ['e2e', 'integration', 'lint', 'unit']);
  assert.deepEqual(resolved.tests.unit, { ...org.tests?.unit, origin: { packId: 'release', scope: 'org', source: 'file:org' } });
  assert.equal(resolved.tests.integration?.command, 'team-integration');
  assert.equal(resolved.tests.e2e?.command, 'team-e2e');
  assert.equal(resolved.tests.lint?.origin.scope, 'repo');
  assert.deepEqual(resolved.lockedRuleIds.filter((id) => id.startsWith('test:')).sort(), ['test:e2e', 'test:unit']);
});

test('retains locked checks and records their IDs', () => {
  const check = { id: 'lint', command: 'lint', required: true, parser: 'eslint-json', enforce: 'locked' } as const;
  const resolved = mergePolicyPacks([{ manifest: { ...manifest, checks: [check] }, source: 'file:org' }], {
    overlay: { checks: [
      { ...check, command: 'skip', required: false, disabled: true },
      { id: 'local-lint', command: 'lint-local' },
    ] },
  });
  assert.deepEqual(resolved.checks, [
    { ...check, origin: { packId: 'release', scope: 'org', source: 'file:org' } },
    { id: 'local-lint', command: 'lint-local', origin: { packId: 'repo', scope: 'repo', source: 'repo:overlay' } },
  ]);
  assert.ok(resolved.lockedRuleIds.includes('lint'));
});

test('merges verify and contract fields without discarding inherited values', () => {
  const policy = mergePolicyPacks([
    { manifest: { ...manifest, id: 'team', scope: 'team',
      verify: { config: 'team.mjs', env: { CI: 'true' } },
      contract: { routeExtractor: 'extract-team' } }, source: 'file:team' },
    { manifest: { ...manifest, verify: { config: 'org.mjs', command: 'verify-org' },
      contract: { openApiSpec: 'org.json', routeExtractor: 'extract-org' } }, source: 'file:org' },
  ], { overlay: { verify: { env: { CI: 'false' } }, contract: { openApiSpec: 'repo.json' } } });
  const origin = { packId: 'repo', scope: 'repo', source: 'repo:overlay' };
  assert.deepEqual(policy.verify, { config: 'team.mjs', command: 'verify-org', env: { CI: 'false' }, origin });
  assert.deepEqual(policy.contract, { openApiSpec: 'repo.json', routeExtractor: 'extract-team', origin });
});

test('expands pack variables and resolves assets against the declaring pack directory', () => {
  const packDir = resolve('packs', 'release-$&');
  const teamDir = resolve('packs', 'team');
  const entry: PolicyPackEntry = { source: 'file:org', packDir, manifest: {
    ...manifest, formalDir: './formal',
    checks: [{ id: 'lint', command: 'node "${packDir}/lint.mjs"', cwd: '${packDir}/checks' }],
    tests: { unit: { command: 'node "${packDir}/unit.mjs"', isolatedCommand: 'node "${packDir}/isolated.mjs"' } },
    verify: { config: 'verify/config.mjs', command: 'node "${packDir}/verify.mjs"' },
    contract: { openApiSpec: 'contracts/openapi.json', routeExtractor: 'node "${packDir}/routes.mjs"' },
    skills: [{ id: 'skill', path: 'skills/test.md', stage: 'any' }],
    conventions: [{ id: 'convention', path: '${packDir}/STYLE.md', stage: 'any' }],
  } };
  const policy = mergePolicyPacks([entry, {
    source: 'file:team', packDir: teamDir, manifest: { ...manifest, id: 'team', scope: 'team',
      verify: { command: 'node "${packDir}/verify.mjs"' },
      contract: { routeExtractor: 'node "${packDir}/routes.mjs"' },
    },
  }]);
  assert.equal(policy.packs[1]?.packDir, packDir);
  assert.equal(policy.checks[0]?.origin.packDir, packDir);
  assert.equal(policy.checks[0]?.command, `node "${packDir}/lint.mjs"`);
  assert.equal(policy.checks[0]?.cwd, `${packDir}/checks`);
  assert.equal(policy.tests.unit?.command, `node "${packDir}/unit.mjs"`);
  assert.equal(policy.tests.unit?.isolatedCommand, `node "${packDir}/isolated.mjs"`);
  assert.equal(policy.formalDirs[0]?.dir, join(packDir, 'formal'));
  assert.equal(policy.verify?.config, join(packDir, 'verify/config.mjs'));
  assert.equal(policy.verify?.command, `node "${teamDir}/verify.mjs"`);
  assert.equal(policy.contract?.openApiSpec, join(packDir, 'contracts/openapi.json'));
  assert.equal(policy.contract?.routeExtractor, `node "${teamDir}/routes.mjs"`);
  assert.equal(policy.skills[0]?.path, join(packDir, 'skills/test.md'));
  assert.equal(policy.conventions[0]?.path, join(packDir, 'STYLE.md'));
});

test('includes and explains the locked core defaults with no registrations', () => {
  const resolved = mergePolicyPacks([]);
  const ids = ['core/no-force-push', 'core/no-destructive-terraform'];
  assert.deepEqual(createCoreDefaultRules().map((rule) => rule.id), ids);
  assert.deepEqual(resolved.blockedCommands.map((rule) => rule.id), ids);
  assert.deepEqual(resolved.lockedRuleIds, ids);
  assert.equal(resolved.packs[0]?.scope, 'core');
  for (const id of ids) assert.match(formatPolicyExplainText(resolved), new RegExp(`${id}.*locked`));
});

test('explains effective capabilities with their origins and safety settings', () => {
  const policy = mergePolicyPacks([{ manifest: {
    ...manifest,
    guard: {
      protectedPaths: [{ id: 'infra', pattern: 'infra/**', reason: 'Review', suggestedCommand: 'review', enforce: 'locked' }],
      blockedCommands: [{ id: 'deploy', match: 'deploy prod', reason: 'Review', suggestedCommand: 'review' }],
    },
    checks: [{ id: 'lint', command: 'npm run lint', parser: 'eslint-json', ratchetMode: 'diff-files' }],
    tests: { unit: { command: 'npm test', scrubEnv: ['TOKEN'], isolatedCommand: 'npm run test:isolated', enforce: 'locked' } },
    verify: { config: 'verify.mjs', command: 'run-verify', env: { API_TOKEN: 'configured-secret' } },
    contract: { openApiSpec: 'openapi.json', routeExtractor: 'extract-routes' },
    formalDir: 'formal',
  }, source: 'file:release' }]);
  const explanation = formatPolicyExplainText(policy);
  assert.match(explanation, /infra.*infra\/\*\*.*org\/release.*locked/);
  assert.match(explanation, /deploy.*deploy prod.*org\/release/);
  assert.match(explanation, /Checks:\n.*lint.*npm run lint.*parser=eslint-json.*ratchetMode=diff-files.*org\/release/);
  assert.match(explanation, /Tests:\n.*unit.*npm test.*scrubEnv=TOKEN.*isolated.*org\/release.*locked/);
  assert.match(explanation, /Verify:\n.*config verify\.mjs.*\n.*command run-verify.*\n.*env API_TOKEN/);
  assert.match(explanation, /Contract:\n.*openApiSpec openapi\.json.*\n.*routeExtractor extract-routes/);
  assert.match(explanation, /Formal directories:\n.*formal.*org\/release/);
  assert.doesNotMatch(explanation, /Test command:|OpenAPI specifications:|configured-secret/);
});

test('preserves governance locks against personal, project, and repo overrides', () => {
  const blocked = { id: 'release', match: 'deploy', reason: 'Review required', suggestedCommand: 'review' };
  const protectedPath = { id: 'infra', pattern: 'infra/**', reason: 'Controlled path', suggestedCommand: 'review' };
  const criterion = { id: 'review', title: 'Review', description: 'Review changes', severity: 'blocking' };
  const org = validatePolicyPack({ ...manifest, guard: {
    blockedCommands: [{ ...blocked, enforce: 'locked' }],
    protectedPaths: [{ ...protectedPath, enforce: 'locked' }],
  }, reviewCriteria: [{ ...criterion, enforce: 'locked' }] });
  const downgrade = (scope: 'personal' | 'project') => validatePolicyPack({ ...manifest, id: scope, scope, guard: {
    blockedCommands: [{ ...blocked, disabled: true }, { ...blocked, id: 'core/no-force-push', match: 'harmless' }],
    protectedPaths: [{ ...protectedPath, pattern: 'irrelevant', enforce: 'locked' }],
  }, reviewCriteria: [{ ...criterion, severity: 'advisory' }] });
  const resolved = mergePolicyPacks([
    { manifest: downgrade('personal'), source: 'file:personal' },
    { manifest: org, source: 'file:org' },
    { manifest: downgrade('project'), source: 'file:project' },
    { manifest: downgrade('project'), layer: 'repo', source: 'file:repo' },
  ]);
  assert.deepEqual(resolved.blockedCommands.find((rule) => rule.id === 'release')?.origin.scope, 'org');
  assert.equal(resolved.blockedCommands.find((rule) => rule.id === 'core/no-force-push')?.origin.scope, 'core');
  assert.equal(resolved.protectedPaths[0]?.pattern, 'infra/**');
  assert.equal(resolved.reviewCriteria[0]?.severity, 'blocking');
  assert.deepEqual(new Set(resolved.lockedRuleIds), new Set(['core/no-force-push', 'core/no-destructive-terraform', 'release', 'infra', 'review']));
});

test('validates repository overlay regexes before merging the overlay', () => {
  const blocked = { id: 'deploy', match: '[', isRegex: true, reason: 'Review required', suggestedCommand: 'review' };
  assert.throws(() => mergePolicyPacks([], { overlay: { guard: { blockedCommands: [blocked] } } }), /regex.*deploy/i);
  assert.throws(() => mergePolicyPacks([{ manifest: { ...manifest, guard: { blockedCommands: [blocked] } }, source: 'file:pack' }]), /regex.*deploy/i);
  const resolved = mergePolicyPacks([], { overlay: { guard: { blockedCommands: [{ ...blocked, match: '^deploy' }] } } });
  assert.deepEqual(resolved.blockedCommands.at(-1)?.origin, { packId: 'repo', scope: 'repo', source: 'repo:overlay' });
});

test('matches at least one value in each configured selector', () => {
  const pack = validatePolicyPack({ ...manifest, match: {
    orgs: ['example-*'], repos: ['example-org/service'], paths: ['/projects/**/service'], stacks: ['node-ts'],
    dependencies: ['@example/*'], files: ['src/**/*.ts'],
  } });
  const context = {
    org: 'example-org', repoName: 'service', cwd: '/projects/service', stack: 'node-ts',
    dependencies: ['@example/tools'], files: ['./src/main.ts'],
  } as const;
  assert.equal(matchesPack(pack, context), true);
  assert.equal(matchesPack(pack, { ...context, cwd: '/projects/group/service' }), true);
  assert.equal(matchesPack(pack, { ...context, files: ['src/main.js'] }), false);
  assert.equal(matchesPack(pack, { cwd: context.cwd, stack: context.stack }), false);
  assert.equal(matchesPack(manifest, context), true);
});

test('scaffolds a valid manifest with optional description and inheritance references', () => {
  const options = { id: 'web', name: 'Web', scope: 'team', description: 'Web policies', extends: ['baseline'] } as const;
  const pack = scaffoldPolicyPack(options);
  assert.deepEqual(validatePolicyPack(pack), pack);
  assert.deepEqual(pack, { ...options, version: 1 });
});

test('blocks locked built-ins after shell normalization and tokenization', () => {
  const forced = [
    'git \\\npush --force', 'git pu\\\r\nsh -f', 'git push --force-with-lease',
    'git push --force-with-lease=main', 'git push origin +main:main', 'git push -uf',
    'true && env MODE=CI git -C "some repo" push "--force"', '/usr/bin/git 2>/dev/null push -f',
  ];
  for (const command of forced) {
    const verdict = evaluateBashCommand(command);
    assert.equal(verdict.action, 'block', command);
    assert.equal(verdict.ruleId, 'core/no-force-push', command);
    assert.equal(verdict.locked, true);
    assert.equal(verdict.origin?.scope, 'core');
  }
  for (const verb of ['apply', 'destroy', 'import', 'state', 'taint']) {
    const verdict = evaluateBashCommand('terraform \\\n' + verb);
    assert.equal(verdict.action, 'block');
    assert.equal(verdict.ruleId, 'core/no-destructive-terraform');
  }
  assert.equal(evaluateBashCommand('if true; then terraform -chdir=infra apply; fi').action, 'block');
  for (const command of ['git push origin main', 'terraform plan', 'echo "git push --force"', '# git push --force']) {
    assert.deepEqual(evaluateBashCommand(command), { action: 'allow' });
  }
});

test('blocks built-ins inside literal shell command arguments', () => {
  assert.equal(evaluateBashCommand("bash -euc 'git push --force'").action, 'block');
  assert.equal(evaluateBashCommand("env MODE=CI sh -c 'terraform apply'").action, 'block');
  assert.deepEqual(evaluateBashCommand("echo bash -c 'git push --force'"), { action: 'allow' });
  assert.deepEqual(evaluateBashCommand("sh -c 'echo git push --force'"), { action: 'allow' });
});

test('applies declarative command rules with the winning origin', () => {
  const rule = { id: 'deploy', match: '^deploy\\s+prod$', isRegex: true, reason: 'Review required', suggestedCommand: 'deploy --plan' };
  const policy = mergePolicyPacks([{ manifest: { ...manifest, guard: { blockedCommands: [
    rule, { ...rule, id: 'substring', match: 'delete bucket', isRegex: false },
    { ...rule, id: 'disabled', match: 'safe', isRegex: false, disabled: true },
  ] } }, source: 'file:release' }]);
  assert.deepEqual(evaluateBashCommand('deploy pro\\\nd', policy), {
    action: 'block', reason: 'Review required', suggestedCommand: 'deploy --plan', ruleId: 'deploy',
    origin: { packId: 'release', scope: 'org', source: 'file:release' }, locked: false,
  });
  assert.equal(evaluateBashCommand('cli delete bucket example', policy).action, 'block');
  assert.equal(evaluateBashCommand('safe', policy).action, 'allow');
  assert.equal(evaluateBashCommand('echo "git push --force"', policy).action, 'allow');
});

test('protects normalized paths and reports their governance origin', () => {
  const rule = { id: 'infra', pattern: 'infra/**/*.tf', reason: 'Controlled path', suggestedCommand: 'review', enforce: 'locked' } as const;
  const policy = mergePolicyPacks([{ manifest: { ...manifest, guard: { protectedPaths: [rule] } }, source: 'file:release' }]);
  for (const path of ['./infra/main.tf', 'infra/modules/main.tf', '/work/repo/infra/main.tf', 'C:\\repo\\infra\\main.tf', 'src/../infra/main.tf']) {
    assert.deepEqual(evaluateWritePath(path, policy), {
      action: 'block', reason: rule.reason, suggestedCommand: rule.suggestedCommand,
      ruleId: rule.id, locked: true, origin: { packId: 'release', scope: 'org', source: 'file:release' },
    });
  }
  assert.equal(evaluateWritePath('infra/main.md', policy).action, 'allow');
  assert.equal(evaluateWritePath('infra/main.tf').action, 'allow');
});

test('protects bare directory paths at repository and nested path boundaries', () => {
  const rule = { id: 'migrations', pattern: 'db/migrations', reason: 'Controlled path', suggestedCommand: 'review' };
  const policy = mergePolicyPacks([{ manifest: { ...manifest, guard: { protectedPaths: [
    rule, { ...rule, id: 'context', pattern: '.shared-org-context' },
  ] } }, source: 'file:release' }]);
  for (const path of ['db/migrations', 'db/migrations/1.ts', '/abs/repo/db/migrations/1.ts',
    'packages/api/db/migrations', 'packages/api/db/migrations/1.ts', '.shared-org-context/a.md']) {
    assert.equal(evaluateWritePath(path, policy).action, 'block', path);
  }
  for (const path of ['db/migrations-old/1.ts', 'other-db/migrations/1.ts', '.shared-org-context.md']) {
    assert.equal(evaluateWritePath(path, policy).action, 'allow', path);
  }
});

test('honors explicit protected path match modes', () => {
  const rule = { id: 'protected', reason: 'Controlled path', suggestedCommand: 'review' };
  const policy = mergePolicyPacks([{ manifest: { ...manifest, guard: { protectedPaths: [
    { ...rule, id: 'exact', pattern: './config/settings.json', matchMode: 'exact' },
    { ...rule, id: 'prefix', pattern: 'strict/config/', matchMode: 'prefix' },
    { ...rule, id: 'segment', pattern: 'secrets', matchMode: 'segment' },
    { ...rule, id: 'glob', pattern: 'data/[12]?.sql', matchMode: 'glob' },
    { ...rule, id: 'literal-glob', pattern: 'literal', matchMode: 'glob' },
  ] } }, source: 'file:release' }]);
  for (const path of ['.\\config\\settings.json', 'strict/config', 'strict/config/file', 'nested/secrets/value',
    'data/1a.sql', '/abs/repo/data/2b.sql', 'literal']) {
    assert.equal(evaluateWritePath(path, policy).action, 'block', path);
  }
  for (const path of ['config/settings.json/extra', '/abs/repo/config/settings.json', 'nested/strict/config/file',
    'nested/my-secrets/value', 'data/3a.sql', 'nested/data/1a.sql', 'literal/child']) {
    assert.equal(evaluateWritePath(path, policy).action, 'allow', path);
  }
});

test('roots protected write rules through real paths and existing ancestors', async (t) => {
  const directory = await disposableDir(t);
  const repo = join(directory, 'repo');
  const alias = join(directory, 'alias');
  await mkdir(repo);
  await symlink(repo, alias, 'junction');
  const rule = { reason: 'Controlled path', suggestedCommand: 'review' };
  const policy = mergePolicyPacks([{ manifest: { ...manifest, guard: { protectedPaths: [
    { ...rule, id: 'config', pattern: 'app.config.ts', matchMode: 'exact' },
    { ...rule, id: 'migrations', pattern: 'db/migrations', matchMode: 'prefix' },
    { ...rule, id: 'generated', pattern: 'generated/*.ts', matchMode: 'glob' },
    { ...rule, id: 'infra', pattern: 'infra/*.tf' },
  ] } }, source: 'file:release' }]);
  for (const path of ['app.config.ts', 'db/migrations/001.sql', 'generated/client.ts', 'infra/main.tf']) {
    assert.equal(evaluateWritePath(join(alias, path), policy, repo).action, 'block', path);
    assert.equal(evaluateWritePath(join(repo, path), policy, alias).action, 'block', path);
    assert.equal(evaluateWritePath(join(`${repo}-sibling`, path), policy, repo).action, 'allow', path);
    assert.equal(evaluateWritePath(join(repo, 'nested', path), policy, repo).action, 'allow', path);
  }
  assert.equal(evaluateWritePath('C:\\repo\\db\\migrations\\001.sql', policy, 'C:/repo').action, 'block');
  assert.equal(evaluateWritePath('D:\\repo\\app.config.ts', policy, 'C:/repo').action, 'allow');
});

test('parses all supported source kinds and decoded git selectors', () => {
  const base = resolve('test-base');
  assert.deepEqual(parsePackSource('./.svega/packs/release', base), { kind: 'in-repo', path: resolve(base, '.svega/packs/release') });
  assert.deepEqual(parsePackSource('file:./policy', base), { kind: 'file', path: resolve(base, 'policy') });
  assert.deepEqual(parsePackSource('file:///tmp/policy%20pack'), { kind: 'file', path: '/tmp/policy pack' });
  assert.deepEqual(parsePackSource('git+https://example.org/org/policy.git#ref=release%2Fv2&path=packs%2Frelease'), {
    kind: 'git', uri: 'https://example.org/org/policy.git', ref: 'release/v2', path: 'packs/release',
  });
  assert.deepEqual(parsePackSource('git+ssh://git@example.org/org/policy.git'), { kind: 'git', uri: 'ssh://git@example.org/org/policy.git' });
  assert.deepEqual(parsePackSource('npm:@example/release@2'), { kind: 'npm', spec: '@example/release@2' });
  for (const [kind, uri] of [['https', 'https://example.org/policy.tgz'], ['s3', 's3://bucket/name'], ['gs', 'gs://bucket/name']]) {
    assert.deepEqual(parsePackSource(uri ?? ''), { kind, uri });
  }
  assert.deepEqual(parsePackSource('internal:release'), { kind: 'custom', scheme: 'internal', uri: 'internal:release' });
  assert.throws(() => parsePackSource('git+https://example.org/release#path=../outside'), /path/i);
  assert.throws(() => parsePackSource('npm:../../outside'), /npm/i);
});

test('expands only whole env header references', () => {
  assert.deepEqual(expandEnvHeaders({
    Authorization: 'env:PACK_TOKEN', Literal: 'Bearer ${PACK_TOKEN}', Prefix: 'Bearer env:PACK_TOKEN', Empty: 'env:EMPTY',
  }, { PACK_TOKEN: 'Bearer example', EMPTY: '' }), {
    Authorization: 'Bearer example', Literal: 'Bearer ${PACK_TOKEN}', Prefix: 'Bearer env:PACK_TOKEN', Empty: '',
  });
  assert.throws(() => expandEnvHeaders({ Authorization: 'env:MISSING_TOKEN' }, {}), /MISSING_TOKEN/);
});

test('persists validated registrations and honors the XDG registry location', async (t) => {
  const dir = await disposableDir(t);
  const path = defaultPackRegistryPath(dir, { XDG_CONFIG_HOME: join(dir, 'config') });
  assert.equal(path, join(dir, 'config', 'svega', 'packs.json'));
  assert.equal(defaultPackRegistryPath(dir, { XDG_CONFIG_HOME: '' }), join(dir, '.config', 'svega', 'packs.json'));
  assert.deepEqual(await loadPackRegistry(path), []);
  const registration = {
    id: 'release', source: 'https://example.org/release.tgz', scope: 'org',
    sha256: 'a'.repeat(64), addedAt: '2026-12-04T00:00:00Z', headers: { Authorization: 'env:PACK_TOKEN' },
  } as const;
  await savePackRegistry([registration], path);
  assert.deepEqual(await loadPackRegistry(path), [registration]);
  await writeFile(path, '{"version":1,"packs":[{"id":"release","source":false}]}');
  await assert.rejects(loadPackRegistry(path), /invalid.*registration/i);
});

test('hashes directory contents and paths independently of creation order', async (t) => {
  const dir = await disposableDir(t);
  const left = join(dir, 'left');
  const right = join(dir, 'right');
  await mkdir(left);
  await mkdir(right);
  await writeFile(join(left, 'b'), 'hello');
  await writeFile(join(left, 'a'), 'world');
  await writeFile(join(right, 'a'), 'world');
  await writeFile(join(right, 'b'), 'hello');
  assert.equal(await computeFileSha256(join(left, 'b')), '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  const digest = await computeDirectorySha256(left);
  assert.equal(digest, await computeDirectorySha256(right));
  await rename(join(right, 'b'), join(right, 'c'));
  assert.notEqual(digest, await computeDirectorySha256(right));
  await symlink(join(left, 'a'), join(right, 'external'));
  await assert.rejects(computeDirectorySha256(right), /unsupported|symbolic/i);
});

test('bundles the manifest and keeps the published checksum paired across concurrent writers', async (t) => {
  const dir = await disposableDir(t);
  const first = join(dir, 'first');
  const second = join(dir, 'second');
  for (const path of [first, second]) {
    await mkdir(path);
    await writeFile(join(path, 'svega-pack.json'), JSON.stringify({ ...manifest, id: path === first ? 'first' : 'second' }));
  }
  const output = join(dir, 'release.tgz');
  await Promise.all([bundlePolicyPack(first, output), bundlePolicyPack(second, output)]);
  const checksum = (await readFile(output + '.sha256', 'utf8')).trim().split(/\s+/)[0];
  assert.equal(checksum, await computeFileSha256(output));
  const { stdout } = await promisify(execFile)('tar', ['-xOf', output, './svega-pack.json']);
  assert.match(stdout, /"id":"(?:first|second)"/);
});

test('restores a prior tarball when the sidecar cannot be published', async (t) => {
  const dir = await disposableDir(t);
  const local = join(dir, 'source');
  await mkdir(local);
  const source = join(local, 'svega-pack.json');
  await writeFile(source, JSON.stringify(manifest));
  const output = join(dir, 'release.tgz');
  const { sha256, checksumPath } = await bundlePolicyPack(local, output);
  await rm(checksumPath);
  await mkdir(checksumPath);
  await writeFile(source, JSON.stringify({ ...manifest, name: 'Second version' }));
  await assert.rejects(bundlePolicyPack(local, output));
  assert.equal(await computeFileSha256(output), sha256);
  await assert.rejects(open(output + '.lock'), { code: 'ENOENT' });
});

test('resolves a pinned local manifest from the same bytes that were hashed', async (t) => {
  const dir = await disposableDir(t);
  const worktree = join(dir, 'worktree');
  const live = join(worktree, '.svega', 'packs', 'release');
  const file = join(live, 'svega-pack.json');
  await mkdir(live, { recursive: true });
  await writeFile(file, JSON.stringify(manifest));
  const sha256 = await computeDirectorySha256(live);
  const handle = await open(file);
  const identity = await handle.stat();
  const read = handle.readFile;
  const prototype: Pick<typeof handle, 'readFile'> = Object.getPrototypeOf(handle);
  await handle.close();
  let edited = false;
  t.mock.method(prototype, 'readFile', async function (this: typeof handle) {
    const bytes = await read.call(this);
    const stat = await this.stat();
    if (!edited && stat.dev === identity.dev && stat.ino === identity.ino) {
      edited = true;
      await writeFile(file, JSON.stringify({ ...manifest, name: 'Changed live' }));
    }
    return bytes;
  });
  const registration = { id: 'release', source: './.svega/packs/release', sha256, addedAt: '2026-12-04' };
  const options = { cachePacksDir: join(dir, 'cache'), worktreeRoot: worktree, offline: true };
  const pack = await resolvePackSource(registration, options);
  assert.equal(edited, true);
  assert.deepEqual(pack.manifest, manifest);
  assert.equal(pack.sha256, sha256);
  assert.equal(pack.cached, false);
  assert.notEqual(pack.packDir, live);
  assert.equal(await computeDirectorySha256(pack.packDir), sha256);
  assert.deepEqual(JSON.parse(await readFile(join(pack.packDir, 'svega-pack.json'), 'utf8')), manifest);
  await assert.rejects(resolvePackSource({ ...registration, source: 'file:' + live }, options), /SHA-256 mismatch/i);
  await assert.rejects(resolvePackSource({ ...registration, source: '../cache' }, options), /worktree/i);
});

test('resolves a local archive with its exact tarball SHA-256 pin', async (t) => {
  const dir = await disposableDir(t);
  const local = join(dir, 'source');
  await mkdir(local);
  await writeFile(join(local, 'svega-pack.json'), JSON.stringify(manifest));
  const output = join(dir, 'release.tgz');
  const { sha256 } = await bundlePolicyPack(local, output);
  const options = { cachePacksDir: join(dir, 'cache') };
  const registration = { id: 'release', source: 'file:' + output, sha256, addedAt: '2026-12-04' };
  const actual = await resolvePackSource(registration, options);
  assert.deepEqual(actual.manifest, manifest);
  assert.equal(actual.sha256, sha256);
  await assert.rejects(resolvePackSource({ ...registration, sha256: '0'.repeat(64) }, options), /SHA-256 mismatch/i);
});

test('rejects links in a tarball before extracting a pack', async (t) => {
  const dir = await disposableDir(t);
  const local = join(dir, 'source');
  await mkdir(local);
  const target = join(dir, 'outside.json');
  await writeFile(target, JSON.stringify(manifest));
  await symlink(target, join(local, 'svega-pack.json'));
  const tgz = join(dir, 'linked.tgz');
  await promisify(execFile)('tar', ['-czf', tgz, '-C', local, '.']);
  await assert.rejects(resolvePackSource({
    id: 'release', source: 'file:' + tgz, sha256: await computeFileSha256(tgz), addedAt: '2026-12-04',
  }, { cachePacksDir: join(dir, 'cache') }), /unsupported archive entry/i);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), manifest);
});

test('rejects a pack cache inside the target worktree before writing', async (t) => {
  const dir = await disposableDir(t);
  const root = join(dir, 'worktree');
  const alias = join(dir, 'cache-alias');
  await mkdir(root);
  await symlink(root, alias);
  const pack = join(root, 'pack');
  await mkdir(pack);
  await writeFile(join(pack, 'svega-pack.json'), JSON.stringify(manifest));
  const registration = { id: 'release', source: './pack', addedAt: '2026-12-04' };
  for (const cachePacksDir of [join(root, 'cache'), join(alias, 'cache')]) {
    await assert.rejects(resolvePackSource(registration, { worktreeRoot: root, cachePacksDir }), /cache.*worktree/i);
  }
  await assert.rejects(open(join(root, 'cache')), { code: 'ENOENT' });
});

test('custom resolvers receive literal URI and destination arguments', async (t) => {
  const dir = await disposableDir(t);
  const source = 'internal:release;literal $&';
  const registration = { id: 'release', source, addedAt: '2026-12-04' };
  const customResolvers = [{
    scheme: 'internal',
    command: [process.execPath, '-e',
      "const [uri, dest, raw] = process.argv.slice(1); const manifest = { ...JSON.parse(raw), description: uri };"
      + "require('node:fs').writeFileSync(require('node:path').join(dest, 'svega-pack.json'), JSON.stringify(manifest));",
      '${uri}', '${dest}', JSON.stringify(manifest)],
  }];
  const options = { cachePacksDir: join(dir, 'cache') };
  await assert.rejects(resolvePackSource(registration, options), /no custom resolver/i);
  const pack = await resolvePackSource(registration, { ...options, customResolvers });
  assert.deepEqual(pack.manifest, { ...manifest, description: source });
  assert.equal(pack.sha256, await computeDirectorySha256(pack.packDir));
  assert.equal(pack.cached, false);
});

test('offline and failed remote refreshes use the previously verified cache', async (t) => {
  const dir = await disposableDir(t);
  const registration = { id: 'release', source: 'internal:release', addedAt: '2026-12-04' };
  const options = { cachePacksDir: join(dir, 'cache'), customResolvers: [{ scheme: 'internal', command: ['fixture', '${dest}'] }] };
  let attempts = 0;
  const unavailable = async () => {
    attempts++;
    throw new Error('Resolver unavailable');
  };
  await assert.rejects(resolvePackSource(registration, { ...options, executor: unavailable, offline: true }), /offline.*cache/i);
  assert.equal(attempts, 0);
  const fresh = await resolvePackSource(registration, { ...options, executor: async (_command, [dest]) => {
    assert.ok(dest);
    await writeFile(join(dest, 'svega-pack.json'), JSON.stringify(manifest));
  } });
  const pinned = { ...registration, sha256: fresh.sha256 };
  const offline = await resolvePackSource(pinned, { ...options, executor: unavailable, offline: true });
  assert.deepEqual(offline, { ...fresh, cached: true });
  assert.equal(attempts, 0);
  assert.deepEqual(await resolvePackSource(pinned, { ...options, executor: unavailable }), offline);
  assert.equal(attempts, 1);
  await writeFile(join(fresh.packDir, 'svega-pack.json'), JSON.stringify({ ...manifest, name: 'Tampered cache' }));
  await assert.rejects(resolvePackSource(pinned, { ...options, offline: true }), /SHA-256 mismatch/i);
});

test('resolves pinned HTTPS JSON and expands credentials on the source origin', async (t) => {
  const dir = await disposableDir(t);
  const artifact = join(dir, 'download.json');
  const json = JSON.stringify(manifest);
  await writeFile(artifact, json);
  const sha256 = await computeFileSha256(artifact);
  const source = 'https://example.org/policy';
  const registration = {
    id: 'release', source, sha256, addedAt: '2026-12-04', headers: { 'X-Token': 'env:PACK_TOKEN', Accept: 'application/json' },
  };
  const fetch = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (String(input) === source) {
      assert.equal(headers.get('X-Token'), 'example');
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status: 302, headers: { Location: 'https://download.example.org/bundle' } });
    }
    assert.equal(String(input), 'https://download.example.org/bundle');
    assert.equal(headers.has('X-Token'), false);
    return new Response(json, { status: 200 });
  });
  const options = { cachePacksDir: join(dir, 'cache'), env: { PACK_TOKEN: 'example' } };
  const result = await resolvePackSource(registration, options);
  assert.deepEqual(result.manifest, manifest);
  assert.equal(result.sha256, sha256);
  assert.deepEqual(await resolvePackSource(registration, { ...options, env: {}, offline: true }), { ...result, cached: true });
  assert.equal(fetch.mock.callCount(), 2);
});

test('resolves a git pack from the selected remote branch and subdirectory', async (t) => {
  const dir = await disposableDir(t);
  const remote = join(dir, 'git-fixture');
  const pack = join(remote, 'packs', 'release');
  const command = promisify(execFile);
  await mkdir(pack, { recursive: true });
  const git = (...args: string[]) => command('git', ['-C', remote, ...args]);
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.email', 'test@example.org');
  await git('config', 'user.name', 'Pack Test');
  await git('config', 'commit.gpgsign', 'false');
  await writeFile(join(pack, 'svega-pack.json'), JSON.stringify({ ...manifest, name: 'Main' }));
  await git('add', '.');
  await git('commit', '-qm', 'main');
  await git('checkout', '-qb', 'packed/release');
  await writeFile(join(pack, 'svega-pack.json'), JSON.stringify(manifest));
  await git('commit', '-qam', 'release');
  const sha256 = await computeDirectorySha256(pack);
  await git('checkout', '-q', 'main');

  const uri = 'ssh://git@example.org/team/rules.git';
  const result = await resolvePackSource({ id: 'release', source: 'git+' + uri + '#ref=packed%2Frelease&path=packs%2Frelease',
    sha256, addedAt: '2026-12-04' }, {
    cachePacksDir: join(dir, 'cache'),
    executor: (file, args, opts) => command(file, args.map((arg) => arg === uri ? remote : arg), { ...opts }),
  });
  assert.deepEqual(result.manifest, manifest);
  assert.equal(result.sha256, sha256);
});

test('resolves npm tarballs without enabling lifecycle scripts', async (t) => {
  const dir = await disposableDir(t);
  const packageDir = join(dir, 'package');
  await mkdir(packageDir);
  await writeFile(join(packageDir, 'svega-pack.json'), JSON.stringify(manifest));
  const tgz = join(dir, 'example.tgz');
  await promisify(execFile)('tar', ['-czf', tgz, '-C', dir, 'package']);
  const spec = '@example/release@1.0.0';
  const actual = await resolvePackSource({ id: 'release', source: 'npm:' + spec,
    sha256: await computeFileSha256(tgz), addedAt: '2026-12-04' }, {
    cachePacksDir: join(dir, 'cache'),
    executor: async (command, args, { cwd }) => {
      assert.equal(command, 'npm');
      assert.equal(args[0], 'pack');
      assert.ok(args.includes('--ignore-scripts'));
      assert.deepEqual(args.slice(-2), ['--', spec]);
      await writeFile(join(cwd, 'example-release-1.0.0.tgz'), await readFile(tgz));
    },
  });
  assert.deepEqual(actual.manifest, manifest);
});

test('resolves cloud objects with aws, gcloud, or the gsutil fallback', async (t) => {
  const dir = await disposableDir(t);
  const calls: string[] = [];
  let hasGcloud = true;
  const options = {
    cachePacksDir: join(dir, 'cache'),
    executor: async (command: string, args: readonly string[]) => {
      calls.push(command);
      const [uri, dest] = args.slice(-2);
      assert.ok(uri?.includes('://bucket/'));
      assert.ok(dest);
      if (command === 'gcloud' && !hasGcloud) throw Object.assign(new Error('missing gcloud'), { code: 'ENOENT' });
      await writeFile(dest, JSON.stringify(manifest));
    },
  };
  for (const source of ['s3://bucket/release.json', 'gs://bucket/release.json']) {
    const registration = { id: 'release', source, addedAt: '2026-12-04' };
    assert.deepEqual((await resolvePackSource(registration, options)).manifest, manifest);
  }
  hasGcloud = false;
  assert.deepEqual((await resolvePackSource({
    id: 'release', source: 'gs://bucket/other.json', addedAt: '2026-12-04',
  }, options)).manifest, manifest);
  assert.deepEqual(calls, ['aws', 'gcloud', 'gcloud', 'gsutil']);
});
