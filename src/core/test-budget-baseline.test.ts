import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './git.js';
import { withAmbientEnv } from './signing-env.js';
import { runStructuralTestBudgetGate } from './test-budget.js';
import {
  compareTestBudgetBaselines, effectiveUnitMetricCeiling, findDuplicateJsonKey,
  parseTestBudgetBaseline, readWorkingTreeTestBudgetBaseline,
} from './test-budget-baseline.js';
import { detectGateLoosening } from './verdict-ledger.js';

const posixOnly = { skip: process.platform === 'win32' };
const isolatedGitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
};

async function createLooseGitFixture(
  t: TestContext,
  initialFiles: Readonly<Record<string, string>>,
): Promise<{ readonly repo: string; readonly baseSha: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-baseline-pure-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const dotGit = join(repo, '.git');
  for (const sub of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags']) {
    mkdirSync(join(dotGit, sub), { recursive: true });
  }
  writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
  const darwinLines = process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : '';
  writeFileSync(
    join(dotGit, 'config'),
    `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n${darwinLines}[user]\n\tname = Test User\n\temail = test@example.com\n`,
  );
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = join(repo, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  const baseSha = withAmbientEnv(isolatedGitEnv, () => tryCommitAllLooseSync(repo, { message: 'initial' }));
  assert.ok(baseSha !== undefined);
  assert.equal(withAmbientEnv(isolatedGitEnv, () => tryResolveLooseHeadSync(repo)), baseSha);
  return { repo, baseSha };
}

test('parseTestBudgetBaseline validates v1/v2 schemas, duplicate keys, pure graduation, and live repo baseline', async () => {
  assert.equal(findDuplicateJsonKey('{"a":1,"b":2}'), undefined);
  assert.equal(findDuplicateJsonKey('{"a":1,"a":2}'), 'a');
  assert.equal(findDuplicateJsonKey('{"maxCases":1,"\\u006daxCases":2}'), 'maxCases');

  const dupRes = parseTestBudgetBaseline('{"schemaVersion":1,"schemaVersion":1}');
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) {
    assert.match(dupRes.errors[0] ?? '', /Duplicate JSON key "schemaVersion"/);
  }

  const v1Valid = parseTestBudgetBaseline(JSON.stringify({
    schemaVersion: 1,
    newUnitDefaults: { maxCases: 64, maxSourceBytes: 131072, allowedEffects: [] },
    ratchetCeilings: { maxLegacyUnits: 2, maxTotalLegacyCases: 85, maxTotalLegacySourceBytes: 20000 },
    legacyUnits: {
      'src/a.test.ts': { maxCases: 10, maxSourceBytes: 5000, allowedEffects: ['spawn', 'timer'] },
      'src/b.test.ts': { maxCases: 75, maxSourceBytes: 15000, allowedEffects: [] },
    },
  }));
  assert.equal(v1Valid.ok, true);
  if (v1Valid.ok) {
    assert.equal(effectiveUnitMetricCeiling(v1Valid.baseline, 'src/a.test.ts', 'spawnAttempts'), 'unbounded');
    assert.equal(effectiveUnitMetricCeiling(v1Valid.baseline, 'src/a.test.ts', 'networkAttempts'), 0);
    assert.equal(effectiveUnitMetricCeiling(v1Valid.baseline, 'src/new.test.ts', 'spawnAttempts'), 0);
    assert.equal(effectiveUnitMetricCeiling(v1Valid.baseline, 'src/new.test.ts', 'cases'), 64);
  }

  const unprunedPure = parseTestBudgetBaseline(JSON.stringify({
    schemaVersion: 1,
    newUnitDefaults: { maxCases: 64, maxSourceBytes: 131072, allowedEffects: [] },
    ratchetCeilings: { maxLegacyUnits: 1, maxTotalLegacyCases: 10, maxTotalLegacySourceBytes: 5000 },
    legacyUnits: {
      'src/pure.test.ts': { maxCases: 10, maxSourceBytes: 5000, allowedEffects: [] },
    },
  }));
  assert.equal(unprunedPure.ok, false);
  if (!unprunedPure.ok) {
    assert.match(unprunedPure.errors.join('\n'), /satisfies pure zero-effect defaults/);
  }

  const unsorted = parseTestBudgetBaseline(JSON.stringify({
    schemaVersion: 1,
    newUnitDefaults: { maxCases: 64, maxSourceBytes: 131072, allowedEffects: [] },
    ratchetCeilings: { maxLegacyUnits: 2, maxTotalLegacyCases: 20, maxTotalLegacySourceBytes: 10000 },
    legacyUnits: {
      'src/z.test.ts': { maxCases: 10, maxSourceBytes: 5000, allowedEffects: ['spawn'] },
      'src/a.test.ts': { maxCases: 10, maxSourceBytes: 5000, allowedEffects: ['spawn'] },
    },
  }));
  assert.equal(unsorted.ok, false);
  if (!unsorted.ok) {
    assert.match(unsorted.errors.join('\n'), /strictly sorted/);
  }

  const v2BadDelay = parseTestBudgetBaseline(JSON.stringify({
    schemaVersion: 2,
    newUnitDefaults: {
      cases: 64,
      sourceBytes: 131072,
      moduleBytes: 12582912,
      spawnAttempts: 0,
      workerStarts: 0,
      realTimerRequests: 0,
      requestedDelayMs: 0,
      blockingWaits: 0,
      networkAttempts: 0,
    },
    ratchetCeilings: { maxLegacyUnits: 1, maxTotalLegacyCases: 5, maxTotalLegacySourceBytes: 2000 },
    legacyUnits: {
      'src/timer.test.ts': {
        limits: { cases: 5, sourceBytes: 2000, realTimerRequests: 2 },
      },
    },
  }));
  assert.equal(v2BadDelay.ok, false);
  if (!v2BadDelay.ok) {
    assert.match(v2BadDelay.errors.join('\n'), /requestedDelayMs/);
  }

  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const liveRaw = await readFile(join(repoRoot, 'scripts', 'test-budget-baseline.json'), 'utf8');
  const liveParsed = parseTestBudgetBaseline(liveRaw);
  assert.equal(liveParsed.ok, true, liveParsed.ok ? '' : liveParsed.errors.join('\n'));
});

test('compareTestBudgetBaselines blocks effect additions, aggregate-neutral transfers, and new legacy units while allowing v1->v2 tightening', () => {
  const baseParsed = parseTestBudgetBaseline(JSON.stringify({
    schemaVersion: 1,
    newUnitDefaults: { maxCases: 64, maxSourceBytes: 131072, allowedEffects: [] },
    ratchetCeilings: { maxLegacyUnits: 2, maxTotalLegacyCases: 30, maxTotalLegacySourceBytes: 20000 },
    legacyUnits: {
      'src/adapters/adapters.test.ts': { maxCases: 10, maxSourceBytes: 8000, allowedEffects: ['spawn', 'timer'] },
      'src/cli.test.ts': { maxCases: 20, maxSourceBytes: 12000, allowedEffects: ['spawn'] },
    },
  }));
  assert.equal(baseParsed.ok, true);
  if (!baseParsed.ok) return;

  const addedNetwork = parseTestBudgetBaseline(JSON.stringify({
    schemaVersion: 1,
    newUnitDefaults: { maxCases: 64, maxSourceBytes: 131072, allowedEffects: [] },
    ratchetCeilings: { maxLegacyUnits: 2, maxTotalLegacyCases: 30, maxTotalLegacySourceBytes: 20000 },
    legacyUnits: {
      'src/adapters/adapters.test.ts': { maxCases: 10, maxSourceBytes: 8000, allowedEffects: ['spawn', 'timer', 'network'] },
      'src/cli.test.ts': { maxCases: 20, maxSourceBytes: 12000, allowedEffects: ['spawn'] },
    },
  }));
  assert.equal(addedNetwork.ok, true);
  if (addedNetwork.ok) {
    const violations = compareTestBudgetBaselines(baseParsed.baseline, addedNetwork.baseline);
    assert.ok(violations.some((v) => v.includes('Loosened src/adapters/adapters.test.ts networkAttempts: 0 to unbounded')));
  }

  const offsettingTransfer = parseTestBudgetBaseline(JSON.stringify({
    schemaVersion: 1,
    newUnitDefaults: { maxCases: 64, maxSourceBytes: 131072, allowedEffects: [] },
    ratchetCeilings: { maxLegacyUnits: 2, maxTotalLegacyCases: 25, maxTotalLegacySourceBytes: 20000 },
    legacyUnits: {
      'src/adapters/adapters.test.ts': { maxCases: 12, maxSourceBytes: 8000, allowedEffects: ['spawn', 'timer'] },
      'src/cli.test.ts': { maxCases: 13, maxSourceBytes: 12000, allowedEffects: ['spawn'] },
    },
  }));
  assert.equal(offsettingTransfer.ok, true);
  if (offsettingTransfer.ok) {
    const violations = compareTestBudgetBaselines(baseParsed.baseline, offsettingTransfer.baseline);
    assert.ok(violations.some((v) => v.includes('Raised src/adapters/adapters.test.ts cases: 10 to 12')));
  }

  const addedExemption = parseTestBudgetBaseline(JSON.stringify({
    schemaVersion: 1,
    newUnitDefaults: { maxCases: 64, maxSourceBytes: 131072, allowedEffects: [] },
    ratchetCeilings: { maxLegacyUnits: 2, maxTotalLegacyCases: 20, maxTotalLegacySourceBytes: 15000 },
    legacyUnits: {
      'src/adapters/adapters.test.ts': { maxCases: 10, maxSourceBytes: 8000, allowedEffects: ['spawn', 'timer'] },
      'src/new-slow.test.ts': { maxCases: 10, maxSourceBytes: 7000, allowedEffects: ['spawn'] },
    },
  }));
  assert.equal(addedExemption.ok, true);
  if (addedExemption.ok) {
    const violations = compareTestBudgetBaselines(baseParsed.baseline, addedExemption.baseline);
    assert.ok(violations.some((v) => v.includes('Added new legacy unit exemption: src/new-slow.test.ts')));
  }

  const tightenedV2 = parseTestBudgetBaseline(JSON.stringify({
    schemaVersion: 2,
    boundary: 'node-unit-v2',
    newUnitDefaults: {
      cases: 64,
      sourceBytes: 131072,
      moduleBytes: 12582912,
      spawnAttempts: 0,
      workerStarts: 0,
      realTimerRequests: 0,
      requestedDelayMs: 0,
      blockingWaits: 0,
      networkAttempts: 0,
    },
    ratchetCeilings: { maxLegacyUnits: 1, maxTotalLegacyCases: 10, maxTotalLegacySourceBytes: 8000 },
    legacyUnits: {
      'src/adapters/adapters.test.ts': {
        limits: { cases: 10, sourceBytes: 8000, moduleBytes: 4194304, spawnAttempts: 6 },
        unboundedEffects: ['realTimerRequests', 'requestedDelayMs'],
      },
    },
  }));
  assert.equal(tightenedV2.ok, true);
  if (tightenedV2.ok) {
    assert.deepEqual(compareTestBudgetBaselines(baseParsed.baseline, tightenedV2.baseline), []);
    const downgraded = compareTestBudgetBaselines(tightenedV2.baseline, baseParsed.baseline);
    assert.ok(downgraded.some((v) => v.includes('Downgraded schemaVersion: 2 to 1')));
  }
});

test('readWorkingTreeTestBudgetBaseline rejects symlinks and ambiguous dual baselines', posixOnly, async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'svega-baseline-fs-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'scripts'), { recursive: true });
  const validJson = JSON.stringify({
    schemaVersion: 1,
    newUnitDefaults: { maxCases: 64, maxSourceBytes: 131072, allowedEffects: [] },
    ratchetCeilings: { maxLegacyUnits: 0, maxTotalLegacyCases: 0, maxTotalLegacySourceBytes: 0 },
    legacyUnits: {},
  });
  await writeFile(join(dir, 'outside.json'), validJson);
  await symlink(join(dir, 'outside.json'), join(dir, '.svega-test-budget.json'));

  const symRes = await readWorkingTreeTestBudgetBaseline(dir);
  assert.equal(symRes.kind, 'invalid');
  if (symRes.kind === 'invalid') {
    assert.match(symRes.errors[0] ?? '', /symbolic link/);
  }

  await rm(join(dir, '.svega-test-budget.json'));
  await writeFile(join(dir, '.svega-test-budget.json'), validJson);
  await writeFile(join(dir, 'scripts', 'test-budget-baseline.json'), validJson);
  const dualRes = await readWorkingTreeTestBudgetBaseline(dir);
  assert.equal(dualRes.kind, 'invalid');
  if (dualRes.kind === 'invalid') {
    assert.match(dualRes.errors[0] ?? '', /Ambiguous test-budget baseline/);
  }
});

test('runStructuralTestBudgetGate and detectGateLoosening catch baseline, self-gate, runner, and preset-override tampering', posixOnly, (t) => withAmbientEnv(isolatedGitEnv, async () => {
  const baseBaseline = {
    schemaVersion: 1,
    newUnitDefaults: { maxCases: 64, maxSourceBytes: 131072, allowedEffects: [] },
    ratchetCeilings: { maxLegacyUnits: 2, maxTotalLegacyCases: 12, maxTotalLegacySourceBytes: 400 },
    legacyUnits: {
      'src/a.test.ts': { maxCases: 5, maxSourceBytes: 200, allowedEffects: ['spawn'] },
      'src/b.test.ts': { maxCases: 7, maxSourceBytes: 200, allowedEffects: ['timer'] },
    },
  };
  const { repo, baseSha } = await createLooseGitFixture(t, {
    '.svega.json': JSON.stringify({
      policyPreset: 'standard',
      testBudget: { version: 1, modes: { unit: {} } },
    }),
    'scripts/self-gate.mjs': 'const PINNED_MAX_LEGACY_UNITS = 2;\nexport default PINNED_MAX_LEGACY_UNITS;\n',
    'scripts/run-tests.mjs': 'export const enforce = true;\n',
    'scripts/test-budget-baseline.json': JSON.stringify(baseBaseline, null, 2),
    'src/a.test.ts': 'export const a = 1;\n',
    'src/b.test.ts': 'export const b = 2;\n',
  });

  await writeFile(join(repo, 'scripts', 'test-budget-baseline.json'), JSON.stringify({
    ...baseBaseline,
    legacyUnits: {
      ...baseBaseline.legacyUnits,
      'src/a.test.ts': { maxCases: 5, maxSourceBytes: 200, allowedEffects: ['spawn', 'network'] },
    },
  }, null, 2));

  const structuralTamper = await runStructuralTestBudgetGate({
    worktreeRoot: repo,
    baseSha,
    changedFiles: ['scripts/test-budget-baseline.json'],
    policy: {},
    effectivePreset: 'standard',
  });
  assert.ok(structuralTamper.blockingFindings.some((f) =>
    f.ruleId === 'test-budget/baseline-ratchet' && f.message.includes('networkAttempts: 0 to unbounded')));
  assert.equal(structuralTamper.outcomes[0]?.decision.kind, 'violation');

  const tamperSha = tryCommitAllLooseSync(repo, { message: 'tamper baseline + runner + pins + preset default' });
  assert.ok(tamperSha !== undefined);
  const baselineFindings = await detectGateLoosening(repo, baseSha, tamperSha);
  assert.equal(baselineFindings.length, 1);
  assert.equal(baselineFindings[0]?.kind, 'policy-weakened');
  assert.match(baselineFindings[0]?.detail ?? '', /networkAttempts: 0 to unbounded/);

  await writeFile(
    join(repo, 'scripts', 'self-gate.mjs'),
    'const PINNED_MAX_LEGACY_UNITS = 10;\nexport default PINNED_MAX_LEGACY_UNITS;\n',
  );
  await writeFile(join(repo, 'scripts', 'run-tests.mjs'), 'export const enforce = false;\n');
  await writeFile(join(repo, '.svega.json'), JSON.stringify({
    policyPreset: 'standard',
    testBudget: { version: 1, modes: { unit: { unit: { spawnAttempts: 4, cases: 120 } } } },
  }));
  const multiTamperSha = tryCommitAllLooseSync(repo, { message: 'tamper pins, runner, and implicit defaults' });
  assert.ok(multiTamperSha !== undefined);
  const multiFindings = await detectGateLoosening(repo, baseSha, multiTamperSha);
  assert.ok(multiFindings.some((f) =>
    f.file === 'scripts/self-gate.mjs' && f.kind === 'policy-weakened' && f.detail.includes('Raised PINNED_MAX_LEGACY_UNITS: 2 to 10')));
  assert.ok(multiFindings.some((f) =>
    f.file === 'scripts/run-tests.mjs' && f.kind === 'gate-config-modified'));
  assert.ok(multiFindings.some((f) =>
    f.file === '.svega.json'
    && f.kind === 'policy-weakened'
    && f.detail.includes('Raised testBudget.modes.unit.unit.spawnAttempts: 0 to 4')
    && f.detail.includes('Raised testBudget.modes.unit.unit.cases: 64 to 120')));

  await writeFile(
    join(repo, 'scripts', 'self-gate.mjs'),
    'const PINNED_MAX_LEGACY_UNITS = 2;\nexport default PINNED_MAX_LEGACY_UNITS;\n',
  );
  await writeFile(join(repo, 'scripts', 'run-tests.mjs'), 'export const enforce = true;\n');
  await writeFile(join(repo, '.svega.json'), JSON.stringify({
    policyPreset: 'standard',
    testBudget: { version: 1, modes: { unit: {} } },
  }));
  await writeFile(join(repo, 'scripts', 'test-budget-baseline.json'), JSON.stringify({
    schemaVersion: 2,
    boundary: 'node-unit-v2',
    newUnitDefaults: {
      cases: 64,
      sourceBytes: 131072,
      moduleBytes: 12582912,
      spawnAttempts: 0,
      workerStarts: 0,
      realTimerRequests: 0,
      requestedDelayMs: 0,
      blockingWaits: 0,
      networkAttempts: 0,
    },
    ratchetCeilings: { maxLegacyUnits: 1, maxTotalLegacyCases: 5, maxTotalLegacySourceBytes: 200 },
    legacyUnits: {
      'src/a.test.ts': { limits: { cases: 5, sourceBytes: 200, spawnAttempts: 2 } },
    },
  }, null, 2));
  const tightenedSha = tryCommitAllLooseSync(repo, { message: 'tighten baseline to v2 and graduate b.test.ts' });
  assert.ok(tightenedSha !== undefined);
  const tightenedFindings = await detectGateLoosening(repo, baseSha, tightenedSha);
  assert.deepEqual(tightenedFindings, []);

  const structuralTightened = await runStructuralTestBudgetGate({
    worktreeRoot: repo,
    baseSha,
    changedFiles: ['scripts/test-budget-baseline.json'],
    policy: {},
    effectivePreset: 'standard',
  });
  assert.deepEqual(structuralTightened.blockingFindings, []);
}));
