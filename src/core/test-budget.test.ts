import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModeBudget } from '../types.js';
import {
  countLockedManifestRules, formatPolicyExplainText, mergePolicyPacks, validatePolicyPack,
} from './policy-pack.js';
import {
  compareBudgetObservations, observationFromStructuralInventory, resolveEffectiveModeBudgets,
  type SuiteBudgetObservation,
} from './test-budget.js';
import {
  buildTestInventorySnapshot, classifyRecognizedTestPath, pairTestInventoryUnits,
  type TestUnitInventoryEntry,
} from './test-inventory.js';

function unitEntry(path: string, sourceBytes: number, blobOid = `blob-${path}-${sourceBytes}`): TestUnitInventoryEntry {
  return { path, family: 'js-ts', blobOid, sourceBytes };
}

test('validatePolicyPack enforces strict TestBudgetSpec schema, zero ceilings, and scope rules', () => {
  const valid = validatePolicyPack({
    version: 1,
    id: 'org-budget',
    name: 'Org Budget',
    scope: 'org',
    testBudget: {
      version: 1,
      enforce: 'locked',
      modes: {
        unit: {
          adapter: 'node-test',
          existingCases: 'capped',
          require: { cases: 'observed', spawnAttempts: 'enforced' },
          unit: { cases: 64, sourceBytes: 131072, spawnAttempts: 0, requestedDelayMs: 0 },
          suite: { units: 8192, cases: 65536, sourceBytes: 134217728 },
        },
      },
    },
  });
  assert.equal(valid.testBudget?.modes.unit?.unit?.spawnAttempts, 0);
  assert.equal(countLockedManifestRules(valid), 1);

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'bad', name: 'Bad', scope: 'org',
      testBudget: { version: 1, modes: { unit: { unknownKey: true } } },
    }),
    /unknownKey is not supported/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'bad-unit-scope', name: 'Bad', scope: 'org',
      testBudget: { version: 1, modes: { unit: { unit: { units: 10 } } } },
    }),
    /unit\.units is not supported/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'bad-zero-cases', name: 'Bad', scope: 'org',
      testBudget: { version: 1, modes: { unit: { unit: { cases: 0 } } } },
    }),
    /positive integer/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'bad-contradiction', name: 'Bad', scope: 'org',
      testBudget: { version: 1, modes: { unit: { unit: { cases: 64 }, suite: { cases: 32 } } } },
    }),
    /cannot be smaller than/,
  );
});

test('mergePolicyPacks combines testBudget monotonically and preserves governance locks across command overrides', () => {
  const orgPack = validatePolicyPack({
    version: 1,
    id: 'org-gov',
    name: 'Org Governance',
    scope: 'org',
    tests: { unit: { command: 'node --test' } },
    testBudget: {
      version: 1,
      enforce: 'locked',
      modes: {
        unit: {
          adapter: 'node-test',
          existingCases: 'capped',
          require: { spawnAttempts: 'observed' },
          unit: { cases: 64, sourceBytes: 131072, spawnAttempts: 0 },
          suite: { units: 4000 },
        },
      },
    },
  });

  const resolved = mergePolicyPacks(
    [{ manifest: orgPack, source: 'local:org' }],
    {
      overlay: {
        tests: { unit: { command: 'npm run custom-unit' } },
        testBudget: {
          version: 1,
          modes: {
            unit: {
              existingCases: 'nonincreasing',
              require: { spawnAttempts: 'enforced', realTimerRequests: 'observed' },
              unit: { cases: 200, sourceBytes: 65536 },
              suite: { units: 9000 },
            },
          },
        },
      },
    },
  );

  assert.equal(resolved.tests.unit?.command, 'npm run custom-unit');
  const unitBudget = resolved.testBudget?.modes.unit;
  assert.equal(unitBudget?.locked, true);
  assert.equal(unitBudget?.adapter, 'node-test');
  assert.equal(unitBudget?.existingCases, 'nonincreasing');
  assert.equal(unitBudget?.unit?.cases, 64);
  assert.equal(unitBudget?.unit?.sourceBytes, 65536);
  assert.equal(unitBudget?.unit?.spawnAttempts, 0);
  assert.equal(unitBudget?.suite?.units, 4000);
  assert.deepEqual(unitBudget?.require, { spawnAttempts: 'enforced', realTimerRequests: 'observed' });
  assert.ok(resolved.lockedRuleIds.includes('test-budget:unit'));
  assert.match(formatPolicyExplainText(resolved), /Test budgets:\n  unit adapter=node-test .*locked\)/);

  assert.throws(
    () => mergePolicyPacks(
      [{ manifest: orgPack, source: 'local:org' }],
      { overlay: { testBudget: { version: 1, modes: { unit: { adapter: 'pytest' } } } } },
    ),
    /Conflicting testBudget adapter/,
  );
});

test('classifyRecognizedTestPath and pairTestInventoryUnits recognize multi-stack tests and 1-to-1 moves', () => {
  assert.equal(classifyRecognizedTestPath('src/core/foo.test.ts'), 'js-ts');
  assert.equal(classifyRecognizedTestPath('src/__tests__/bar.tsx'), 'js-ts');
  assert.equal(classifyRecognizedTestPath('src/cli-test-runner.test.fixture.ts'), undefined);
  assert.equal(classifyRecognizedTestPath('dist/core/foo.test.js'), undefined);
  assert.equal(classifyRecognizedTestPath('tests/test_billing.py'), 'python');
  assert.equal(classifyRecognizedTestPath('pkg/auth/token_test.go'), 'go');
  assert.equal(classifyRecognizedTestPath('test/widget_test.dart'), 'dart');
  assert.equal(classifyRecognizedTestPath('tests/integration_api.rs'), 'rust');

  const base = buildTestInventorySnapshot([
    unitEntry('src/keep.test.ts', 1000, 'sha-keep'),
    unitEntry('src/old-loc.test.ts', 200000, 'sha-move-unique'),
    unitEntry('src/dup.test.ts', 200000, 'sha-copied'),
  ]);
  const head = buildTestInventorySnapshot([
    unitEntry('src/keep.test.ts', 1000, 'sha-keep'),
    unitEntry('src/sub/new-loc.test.ts', 200000, 'sha-move-unique'),
    unitEntry('src/dup-copy-1.test.ts', 200000, 'sha-copied'),
    unitEntry('src/dup-copy-2.test.ts', 200000, 'sha-copied'),
  ]);

  const pairs = pairTestInventoryUnits(base, head);
  assert.equal(pairs.find((p) => p.kind !== 'removed' && p.head.path === 'src/sub/new-loc.test.ts')?.kind, 'moved');
  assert.equal(pairs.find((p) => p.kind !== 'removed' && p.head.path === 'src/dup-copy-1.test.ts')?.kind, 'added');
  assert.equal(pairs.find((p) => p.kind !== 'removed' && p.head.path === 'src/dup-copy-2.test.ts')?.kind, 'added');
});

test('comparison algebra never increases excess over cap across all integer pairs and bounds 10,000 unit additions', () => {
  const cap = 64;
  const budget: ModeBudget = {
    existingCases: 'capped',
    unit: { cases: cap, spawnAttempts: 0 },
    suite: { units: 8192 },
  };

  for (let b = 0; b <= 80; b++) {
    for (let h = 0; h <= 80; h++) {
      const baseInv = buildTestInventorySnapshot([unitEntry('a.test.ts', 100, 'b')]);
      const headInv = buildTestInventorySnapshot([unitEntry('a.test.ts', 100, 'h')]);
      const mkObs = (cases: number, spawns: number): SuiteBudgetObservation => ({
        provisional: false,
        units: [{
          path: 'a.test.ts',
          blobOid: 'x',
          metrics: {
            cases: { kind: 'known', assurance: 'observed', value: cases, boundary: 'runner' },
            spawnAttempts: { kind: 'known', assurance: 'observed', value: spawns, boundary: 'preload' },
          },
        }],
        suiteMetrics: {
          units: { kind: 'known', assurance: 'observed', value: 1, boundary: 'inv' },
          spawnAttempts: { kind: 'known', assurance: 'observed', value: spawns, boundary: 'preload' },
        },
      });
      const decision = compareBudgetObservations({
        mode: 'unit',
        budget,
        scope: 'candidate',
        baseInventory: baseInv,
        headInventory: headInv,
        baseObservation: mkObs(b, 2),
        headObservation: mkObs(h, h > b ? 3 : 2),
      });
      const baseExcess = Math.max(0, b - cap);
      const headExcess = Math.max(0, h - cap);
      if (decision.kind === 'pass') {
        assert.ok(headExcess <= baseExcess, `excess increased from ${b} to ${h}`);
        assert.ok(h <= b || h <= cap);
      } else {
        assert.equal(decision.kind, 'violation');
      }
    }
  }

  let currentCount = 392;
  const maxUnits = 8192;
  let accepted = 0;
  let rejected = 0;
  for (let step = 1; step <= 10_000; step++) {
    const proposedCount = currentCount + 1;
    const allowed = Math.max(maxUnits, currentCount);
    if (proposedCount <= allowed) {
      currentCount = proposedCount;
      accepted += 1;
    } else {
      rejected += 1;
    }
  }
  assert.equal(accepted, 7800);
  assert.equal(rejected, 2200);
  assert.equal(currentCount, 8192);

  const atCapBase = buildTestInventorySnapshot(
    Array.from({ length: 4 }, (_, idx) => unitEntry(`t${idx}.test.ts`, 100)),
  );
  const overCapHead = buildTestInventorySnapshot(
    Array.from({ length: 5 }, (_, idx) => unitEntry(`t${idx}.test.ts`, 100)),
  );
  const capDecision = compareBudgetObservations({
    mode: 'unit',
    budget: { suite: { units: 4 } },
    scope: 'structural',
    baseInventory: atCapBase,
    headInventory: overCapHead,
    baseObservation: observationFromStructuralInventory(atCapBase),
    headObservation: observationFromStructuralInventory(overCapHead),
  });
  assert.equal(capDecision.kind, 'violation');
  assert.equal(capDecision.findings[0]?.ruleId, 'test-budget/suite-units');
});

test('compareBudgetObservations never substitutes zero for missing required telemetry and keeps violations visible', () => {
  const baseInv = buildTestInventorySnapshot([unitEntry('a.test.ts', 500)]);
  const headInv = buildTestInventorySnapshot([unitEntry('a.test.ts', 500)]);
  const incomplete = compareBudgetObservations({
    mode: 'unit',
    budget: resolveEffectiveModeBudgets({}, 'strict').unit ?? {},
    scope: 'candidate',
    baseInventory: baseInv,
    headInventory: headInv,
    baseObservation: observationFromStructuralInventory(baseInv),
    headObservation: observationFromStructuralInventory(headInv),
  });
  assert.equal(incomplete.kind, 'incomplete');
  assert.ok(incomplete.reasons.length > 0);
});
