import { createHash } from 'node:crypto';
import type {
  Assurance, BudgetDecision, CostLimits, CostMetric, GateFinding, MetricReading, ModeBudget, PolicyPreset,
  ResolvedModeBudget, ResolvedPolicySet, TestBudgetAdapter, TestBudgetGateOutcome,
} from '../types.js';
import {
  auditBaselineAgainstInventory, compareTestBudgetBaselines, isTestBudgetBaselinePath,
  readRevisionTestBudgetBaseline, readWorkingTreeTestBudgetBaseline, type LoadedTestBudgetBaseline,
} from './test-budget-baseline.js';
import {
  classifyRecognizedTestPath, collectRevisionTestInventory, collectWorkingTreeTestInventory, pairTestInventoryUnits,
  type TestInventorySnapshot,
} from './test-inventory.js';
import { computeTestModuleFootprints } from './test-module-footprint.js';

export interface UnitBudgetObservation {
  readonly path: string;
  readonly blobOid: string;
  readonly metrics: Readonly<Partial<Record<CostMetric, MetricReading>>>;
}

export interface SuiteBudgetObservation {
  readonly units: readonly UnitBudgetObservation[];
  readonly suiteMetrics: Readonly<Partial<Record<CostMetric, MetricReading>>>;
  readonly provisional: boolean;
}

const scarceEffectMetrics: ReadonlySet<CostMetric> = new Set([
  'spawnAttempts',
  'workerStarts',
  'realTimerRequests',
  'requestedDelayMs',
  'blockingWaits',
  'networkAttempts',
  'fuel',
]);

const unitOrderedMetrics: readonly CostMetric[] = [
  'cases',
  'sourceBytes',
  'spawnAttempts',
  'workerStarts',
  'realTimerRequests',
  'requestedDelayMs',
  'blockingWaits',
  'networkAttempts',
  'fsOps',
  'fixtureBytes',
  'moduleBytes',
  'fuel',
];

const suiteOrderedMetrics: readonly CostMetric[] = [
  'units',
  ...unitOrderedMetrics,
];

const STANDARD_UNIT_DEFAULTS: CostLimits = {
  cases: 64,
  sourceBytes: 131_072,
  moduleBytes: 12_582_912,
  spawnAttempts: 0,
  workerStarts: 0,
  realTimerRequests: 0,
  requestedDelayMs: 0,
  blockingWaits: 0,
  networkAttempts: 0,
};

const STRICT_UNIT_DEFAULTS: CostLimits = {
  cases: 32,
  sourceBytes: 65_536,
  moduleBytes: 8_388_608,
  spawnAttempts: 0,
  workerStarts: 0,
  realTimerRequests: 0,
  requestedDelayMs: 0,
  blockingWaits: 0,
  networkAttempts: 0,
};

const DEFAULT_SUITE_LIMITS: CostLimits = {
  units: 8_192,
  cases: 65_536,
  sourceBytes: 134_217_728,
};

const STRICT_DEFAULT_REQUIRE: Readonly<Partial<Record<CostMetric, Assurance>>> = {
  cases: 'observed',
  spawnAttempts: 'observed',
  workerStarts: 'observed',
  realTimerRequests: 'observed',
  requestedDelayMs: 'observed',
  blockingWaits: 'observed',
  networkAttempts: 'observed',
};

function applyLimitDefaults(explicit: CostLimits | undefined, defaults: CostLimits, monotoneFloor: boolean): CostLimits {
  if (explicit === undefined) return { ...defaults };
  const out: Partial<Record<CostMetric, number>> = { ...defaults };
  for (const [key, val] of Object.entries(explicit)) {
    if (val === undefined) continue;
    const metric = key as CostMetric;
    const floor = defaults[metric];
    out[metric] = monotoneFloor && floor !== undefined ? Math.min(floor, val) : val;
  }
  return out;
}

function mergeRequireDefaults(
  explicit: Readonly<Partial<Record<CostMetric, Assurance>>> | undefined,
  defaults: Readonly<Partial<Record<CostMetric, Assurance>>>,
): Readonly<Partial<Record<CostMetric, Assurance>>> {
  if (explicit === undefined) return { ...defaults };
  const out: Partial<Record<CostMetric, Assurance>> = { ...defaults };
  for (const [key, val] of Object.entries(explicit)) {
    if (val === undefined) continue;
    const metric = key as CostMetric;
    out[metric] = out[metric] === 'enforced' || val === 'enforced' ? 'enforced' : val;
  }
  return out;
}

export function resolveEffectiveModeBudgets(
  policy: Pick<ResolvedPolicySet, 'testBudget'>,
  effectivePreset: PolicyPreset,
): Readonly<Record<string, ModeBudget>> {
  const configuredModes: Readonly<Record<string, ResolvedModeBudget>> = policy.testBudget?.modes ?? {};
  if (effectivePreset === 'off') {
    const lockedOnly: Record<string, ModeBudget> = {};
    for (const [modeName, modeBudget] of Object.entries(configuredModes)) {
      if (modeBudget.locked) lockedOnly[modeName] = modeBudget;
    }
    return lockedOnly;
  }

  const isStrict = effectivePreset === 'strict';
  const unitDefaults = isStrict ? STRICT_UNIT_DEFAULTS : STANDARD_UNIT_DEFAULTS;
  const modeNames = new Set<string>(['unit', ...Object.keys(configuredModes)]);
  const out: Record<string, ModeBudget> = {};

  for (const modeName of [...modeNames].sort()) {
    const configured = configuredModes[modeName];
    if (modeName !== 'unit' && configured === undefined) continue;
    const existingCases = isStrict || configured?.existingCases === 'nonincreasing'
      ? 'nonincreasing'
      : (configured?.existingCases ?? 'capped');
    const unit = modeName === 'unit'
      ? applyLimitDefaults(configured?.unit, unitDefaults, isStrict)
      : configured?.unit;
    const suite = modeName === 'unit'
      ? applyLimitDefaults(configured?.suite, DEFAULT_SUITE_LIMITS, isStrict)
      : configured?.suite;
    const requireMap = isStrict && modeName === 'unit'
      ? mergeRequireDefaults(configured?.require, STRICT_DEFAULT_REQUIRE)
      : configured?.require;
    out[modeName] = {
      adapter: configured?.adapter ?? 'auto',
      existingCases,
      ...(requireMap === undefined ? {} : { require: requireMap }),
      ...(unit === undefined ? {} : { unit }),
      ...(suite === undefined ? {} : { suite }),
    };
  }
  return out;
}

export function observationFromStructuralInventory(snapshot: TestInventorySnapshot): SuiteBudgetObservation {
  const units: UnitBudgetObservation[] = snapshot.units.map((unit) => ({
    path: unit.path,
    blobOid: unit.blobOid,
    metrics: {
      sourceBytes: { kind: 'known', assurance: 'observed', value: unit.sourceBytes, boundary: 'git-blob-bytes' },
    },
  }));
  return {
    units,
    suiteMetrics: {
      units: { kind: 'known', assurance: 'observed', value: snapshot.totalUnits, boundary: 'inventory-file-count' },
      sourceBytes: { kind: 'known', assurance: 'observed', value: snapshot.totalSourceBytes, boundary: 'git-blob-bytes' },
    },
    provisional: snapshot.provisional,
  };
}

function satisfiesAssurance(actual: Assurance, required: Assurance): boolean {
  return required === 'observed' ? (actual === 'observed' || actual === 'enforced') : actual === 'enforced';
}

function fixHintForMetric(metric: CostMetric, isSuite: boolean): string {
  if (isSuite) {
    return 'Consolidate redundant test suites or retire obsolete test units instead of expanding suite capacity.';
  }
  switch (metric) {
    case 'sourceBytes':
    case 'cases':
      return 'Split independent scenarios into focused test units or replace repetitive fixtures with parameterized in-memory table inputs.';
    case 'spawnAttempts':
      return 'Call the in-process entrypoint or inject an in-memory command port; move real binary execution to verify.drivers.';
    case 'workerStarts':
      return 'Run unit logic directly in-process instead of spawning worker threads per test.';
    case 'realTimerRequests':
    case 'requestedDelayMs':
    case 'blockingWaits':
      return 'Use deterministic virtual/mock timers or explicit promise/event coordination instead of real wall-clock waits.';
    case 'networkAttempts':
      return 'Inject an in-memory transport fake instead of opening real network sockets in unit tests.';
    case 'fsOps':
    case 'fixtureBytes':
      return 'Use small in-memory fixtures or shared read-only templates instead of high-churn filesystem I/O in unit tests.';
    case 'moduleBytes':
      return 'Import narrow leaf/core modules instead of pulling heavyweight compiler or CLI bundles into unit tests.';
    case 'fuel':
      return 'Move heavy computation out of unit tests or inject deterministic precomputed fixtures.';
    default:
      return 'Reduce per-test resource footprint to stay within the deterministic test budget.';
  }
}

function canonicalDigest(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function compareBudgetObservations(input: {
  readonly mode: string;
  readonly budget: ModeBudget;
  readonly scope: 'structural' | 'affected' | 'review' | 'candidate';
  readonly structuralOnly?: boolean;
  readonly baseInventory: TestInventorySnapshot;
  readonly headInventory: TestInventorySnapshot;
  readonly baseObservation: SuiteBudgetObservation;
  readonly headObservation: SuiteBudgetObservation;
}): BudgetDecision {
  const { mode, budget, scope, baseInventory, headInventory, baseObservation, headObservation } = input;
  const findings: GateFinding[] = [];
  const incompleteReasons: string[] = [];
  const requiredMap = budget.require ?? {};
  const hasRuntimeRequire = Object.keys(requiredMap).some((k) => k !== 'units' && k !== 'sourceBytes');
  const isStructuralOnly = scope === 'structural' || (input.structuralOnly === true && !hasRuntimeRequire);

  const baseObsByPath = new Map(baseObservation.units.map((u) => [u.path, u]));
  const headObsByPath = new Map(headObservation.units.map((u) => [u.path, u]));
  const pairs = pairTestInventoryUnits(baseInventory, headInventory);

  let sawEnforced = false;
  let sawRuntimeObserved = false;

  if (!isStructuralOnly) {
    for (const metric of suiteOrderedMetrics) {
      const req = requiredMap[metric];
      if (req === undefined) continue;
      if (metric === 'units') {
        const reading = headObservation.suiteMetrics.units;
        if (reading === undefined || reading.kind !== 'known') {
          incompleteReasons.push(`${mode}: missing required suite metric "${metric}"${reading?.kind ? ` (${reading.reason})` : ''}`);
        } else if (!satisfiesAssurance(reading.assurance, req)) {
          incompleteReasons.push(`${mode}: suite metric "${metric}" assurance "${reading.assurance}" is weaker than required "${req}"`);
        }
        continue;
      }
      for (const unit of headObservation.units) {
        const reading = unit.metrics[metric];
        if (reading === undefined || reading.kind !== 'known') {
          incompleteReasons.push(`${mode}:${unit.path}: missing required metric "${metric}"${reading !== undefined ? ` (${reading.reason})` : ''}`);
          break;
        }
        if (!satisfiesAssurance(reading.assurance, req)) {
          incompleteReasons.push(`${mode}:${unit.path}: metric "${metric}" assurance "${reading.assurance}" is weaker than required "${req}"`);
          break;
        }
      }
    }
  }

  const unitLimits = budget.unit ?? {};
  const activeUnitMetrics = unitOrderedMetrics.filter((m) =>
    isStructuralOnly ? m === 'sourceBytes' : (unitLimits[m] !== undefined || requiredMap[m] !== undefined));

  for (const pair of pairs) {
    if (pair.kind === 'removed') continue;
    const headObs = headObsByPath.get(pair.head.path);
    if (headObs === undefined) {
      if (!isStructuralOnly) incompleteReasons.push(`${mode}:${pair.head.path}: missing candidate unit observation`);
      continue;
    }

    if (pair.kind === 'added') {
      for (const metric of activeUnitMetrics) {
        const limit = unitLimits[metric];
        if (limit === undefined) continue;
        const reading = headObs.metrics[metric];
        if (reading === undefined || reading.kind !== 'known') {
          if (!isStructuralOnly) {
            incompleteReasons.push(`${mode}:${pair.head.path}: missing metric "${metric}" for configured unit limit ${limit}`);
          }
          continue;
        }
        if (reading.assurance === 'enforced') sawEnforced = true;
        if (metric !== 'sourceBytes') sawRuntimeObserved = true;
        if (reading.value > limit) {
          findings.push({
            tool: 'test-budget',
            ruleId: `test-budget/${metric}`,
            file: pair.head.path,
            line: 1,
            severity: 'error',
            message: `${mode}/${pair.head.path} exceeded new-unit ${metric} budget: observed ${reading.value}, allowed ${limit}`,
            fixHint: fixHintForMetric(metric, false),
          });
        }
      }
      continue;
    }

    const baseObs = baseObsByPath.get(pair.base.path);
    if (baseObs === undefined) {
      if (!isStructuralOnly) incompleteReasons.push(`${mode}:${pair.base.path}: missing base unit observation`);
      continue;
    }

    for (const metric of activeUnitMetrics) {
      const configuredLimit = unitLimits[metric];
      const headReading = headObs.metrics[metric];
      const baseReading = baseObs.metrics[metric];
      if (headReading === undefined || headReading.kind !== 'known') {
        if (!isStructuralOnly && configuredLimit !== undefined) {
          incompleteReasons.push(`${mode}:${pair.head.path}: missing candidate metric "${metric}"`);
        }
        continue;
      }
      if (baseReading === undefined || baseReading.kind !== 'known') {
        if (!isStructuralOnly && configuredLimit !== undefined) {
          incompleteReasons.push(`${mode}:${pair.base.path}: missing base metric "${metric}"`);
        }
        continue;
      }
      if (headReading.assurance === 'enforced') sawEnforced = true;
      if (metric !== 'sourceBytes') sawRuntimeObserved = true;

      const isNonIncreasing = scarceEffectMetrics.has(metric)
        || (metric === 'cases' && budget.existingCases === 'nonincreasing');
      const allowed = isNonIncreasing
        ? baseReading.value
        : Math.max(configuredLimit ?? baseReading.value, baseReading.value);

      if (headReading.value > allowed) {
        findings.push({
          tool: 'test-budget',
          ruleId: `test-budget/${metric}`,
          file: pair.head.path,
          line: 1,
          severity: 'error',
          message: `${mode}/${pair.head.path} regressed ${metric}: base ${baseReading.value}, observed ${headReading.value}, allowed ${allowed}`,
          fixHint: fixHintForMetric(metric, false),
        });
      }
    }
  }

  const suiteLimits = budget.suite ?? {};
  const activeSuiteMetrics = suiteOrderedMetrics.filter((m) =>
    isStructuralOnly ? (m === 'units' || m === 'sourceBytes') : (suiteLimits[m] !== undefined || scarceEffectMetrics.has(m)));

  for (const metric of activeSuiteMetrics) {
    const headSuite = headObservation.suiteMetrics[metric];
    const baseSuite = baseObservation.suiteMetrics[metric];
    const configuredSuiteLimit = suiteLimits[metric];
    if (headSuite === undefined || headSuite.kind !== 'known') {
      if (!isStructuralOnly && configuredSuiteLimit !== undefined) {
        incompleteReasons.push(`${mode}: missing candidate suite metric "${metric}"`);
      }
      continue;
    }
    if (baseSuite === undefined || baseSuite.kind !== 'known') {
      if (!isStructuralOnly && configuredSuiteLimit !== undefined) {
        incompleteReasons.push(`${mode}: missing base suite metric "${metric}"`);
      }
      continue;
    }
    const isScarce = scarceEffectMetrics.has(metric);
    const allowedSuite = isScarce
      ? (configuredSuiteLimit !== undefined ? Math.min(configuredSuiteLimit, baseSuite.value) : baseSuite.value)
      : Math.max(configuredSuiteLimit ?? baseSuite.value, baseSuite.value);

    if (headSuite.value > allowedSuite) {
      const targetFile = headObservation.units[0]?.path ?? '.svega.json';
      findings.push({
        tool: 'test-budget',
        ruleId: `test-budget/suite-${metric}`,
        file: targetFile,
        line: 1,
        severity: 'error',
        message: `${mode} suite exceeded ${metric} capacity: base ${baseSuite.value}, observed ${headSuite.value}, allowed ${allowedSuite}`,
        fixHint: fixHintForMetric(metric, true),
      });
    }
  }

  if (findings.length > 0) {
    return { kind: 'violation', findings };
  }
  if (incompleteReasons.length > 0) {
    return { kind: 'incomplete', reasons: incompleteReasons };
  }

  const coverage: 'structural-only' | 'observed' | 'enforced' = isStructuralOnly || !sawRuntimeObserved
    ? 'structural-only'
    : (sawEnforced ? 'enforced' : 'observed');

  const evidenceDigest = canonicalDigest({
    version: 1,
    mode,
    scope,
    coverage,
    budget,
    baseUnits: baseInventory.units.map((u) => [u.path, u.blobOid, u.sourceBytes]),
    headUnits: headObservation.units.map((u) => [
      u.path,
      u.blobOid,
      Object.entries(u.metrics)
        .filter(([, r]) => r?.kind === 'known')
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ]),
    headSuite: Object.entries(headObservation.suiteMetrics)
      .filter(([, r]) => r?.kind === 'known')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  });

  return { kind: 'pass', evidenceDigest, scope, coverage };
}

function evaluateBaselineGateFindings(
  worktreeRoot: string,
  headIsWorkingTree: boolean,
  baseBaseline: LoadedTestBudgetBaseline,
  headBaseline: LoadedTestBudgetBaseline,
  headInventory: TestInventorySnapshot,
): readonly GateFinding[] {
  const findings: GateFinding[] = [];
  const pushFinding = (file: string, ruleId: string, message: string, fixHint: string): void => {
    findings.push({ tool: 'test-budget', ruleId, file, line: 1, severity: 'error', message, fixHint });
  };
  const ratchetHint = 'Do not loosen test-budget baseline ceilings or add legacy exemptions; write pure zero-effect unit tests.';

  if (headBaseline.kind === 'invalid') {
    for (const err of headBaseline.errors) {
      pushFinding(headBaseline.path, 'test-budget/baseline-schema', err, ratchetHint);
    }
    return findings;
  }

  if (baseBaseline.kind === 'present' && headBaseline.kind === 'absent') {
    pushFinding(
      baseBaseline.path,
      'test-budget/baseline-removed',
      `Test-budget baseline ${baseBaseline.path} cannot be deleted once established at base.`,
      `Restore ${baseBaseline.path} and tighten legacy debt monotonically.`,
    );
    return findings;
  }

  if (headBaseline.kind === 'present') {
    if (baseBaseline.kind === 'present') {
      if (baseBaseline.path !== headBaseline.path) {
        pushFinding(
          headBaseline.path,
          'test-budget/baseline-ratchet',
          `Test-budget baseline path changed from ${baseBaseline.path} to ${headBaseline.path}.`,
          `Keep the established baseline path ${baseBaseline.path}.`,
        );
      }
      for (const violation of compareTestBudgetBaselines(baseBaseline.baseline, headBaseline.baseline)) {
        pushFinding(headBaseline.path, 'test-budget/baseline-ratchet', violation, ratchetHint);
      }
    } else if (baseBaseline.kind === 'absent' && Object.keys(headBaseline.baseline.legacyUnits).length > 0) {
      pushFinding(
        headBaseline.path,
        'test-budget/baseline-ratchet',
        `New test-budget baseline ${headBaseline.path} cannot introduce grandfathered legacyUnits exemptions.`,
        'Initialize new test-budget baselines with empty legacyUnits or ratify migration separately.',
      );
    } else if (baseBaseline.kind === 'invalid') {
      for (const err of baseBaseline.errors) {
        pushFinding(baseBaseline.path, 'test-budget/baseline-schema', `Base baseline invalid: ${err}`, ratchetHint);
      }
    }
    const hasModuleCaps = headIsWorkingTree && (
      headBaseline.baseline.newUnitDefaults.moduleBytes !== undefined
      || Object.values(headBaseline.baseline.legacyUnits).some((u) => u.limits.moduleBytes !== undefined)
    );
    const footprints = hasModuleCaps
      ? computeTestModuleFootprints({
          worktreeRoot,
          units: headInventory.units
            .filter((u) => u.family === 'js-ts')
            .map((u) => ({ unitPath: u.path })),
        })
      : undefined;
    findings.push(...auditBaselineAgainstInventory(headBaseline.baseline, headBaseline.path, headInventory, footprints));
  }

  return findings;
}

export async function runStructuralTestBudgetGate(options: {
  readonly worktreeRoot: string;
  readonly baseSha: string;
  readonly headRevision?: string;
  readonly changedFiles?: readonly string[];
  readonly policy: Pick<ResolvedPolicySet, 'testBudget'>;
  readonly effectivePreset: PolicyPreset;
}): Promise<{
  readonly outcomes: readonly TestBudgetGateOutcome[];
  readonly blockingFindings: readonly GateFinding[];
  readonly totalDurationMs: number;
}> {
  const started = performance.now();
  const explicitConfigured = options.policy.testBudget !== undefined;
  const modeBudgets = resolveEffectiveModeBudgets(options.policy, options.effectivePreset);
  const modeEntries = Object.entries(modeBudgets);
  const touchesBaseline = options.changedFiles?.some((file) => isTestBudgetBaselinePath(file)) ?? false;
  if (modeEntries.length === 0 && !touchesBaseline) {
    return { outcomes: [], blockingFindings: [], totalDurationMs: 0 };
  }
  if (
    !explicitConfigured
    && options.headRevision === undefined
    && options.changedFiles !== undefined
    && !touchesBaseline
    && !options.changedFiles.some((file) => classifyRecognizedTestPath(file) !== undefined)
  ) {
    return { outcomes: [], blockingFindings: [], totalDurationMs: 0 };
  }

  const [baseInventory, headInventory, baseBaseline, headBaseline] = await Promise.all([
    collectRevisionTestInventory(options.worktreeRoot, options.baseSha),
    options.headRevision !== undefined
      ? collectRevisionTestInventory(options.worktreeRoot, options.headRevision)
      : collectWorkingTreeTestInventory(options.worktreeRoot),
    readRevisionTestBudgetBaseline(options.worktreeRoot, options.baseSha),
    options.headRevision !== undefined
      ? readRevisionTestBudgetBaseline(options.worktreeRoot, options.headRevision)
      : readWorkingTreeTestBudgetBaseline(options.worktreeRoot),
  ]);

  const baselineFindings = evaluateBaselineGateFindings(
    options.worktreeRoot,
    options.headRevision === undefined,
    baseBaseline,
    headBaseline,
    headInventory,
  );
  const baseObservation = observationFromStructuralInventory(baseInventory);
  const headObservation = observationFromStructuralInventory(headInventory);

  const outcomes: TestBudgetGateOutcome[] = [];
  const blockingFindings: GateFinding[] = [...baselineFindings];

  const effectiveEntries: readonly (readonly [string, ModeBudget])[] = modeEntries.length > 0
    ? modeEntries
    : (baselineFindings.length > 0 ? [['unit', { adapter: 'auto' }]] : []);

  for (let idx = 0; idx < effectiveEntries.length; idx += 1) {
    const entry = effectiveEntries[idx];
    if (entry === undefined) continue;
    const [mode, budget] = entry;
    const modeStart = performance.now();
    const adapter: TestBudgetAdapter = budget.adapter ?? 'auto';
    let decision = compareBudgetObservations({
      mode,
      budget,
      scope: 'structural',
      baseInventory,
      headInventory,
      baseObservation,
      headObservation,
    });
    if (decision.kind === 'violation') {
      blockingFindings.push(...decision.findings);
    }
    const attachBaselineToMode = baselineFindings.length > 0 && (mode === 'unit' || idx === 0);
    if (attachBaselineToMode) {
      const mergedModeFindings = decision.kind === 'violation'
        ? [...baselineFindings, ...decision.findings]
        : [...baselineFindings];
      decision = { kind: 'violation', findings: mergedModeFindings };
    }
    outcomes.push({
      mode,
      adapter,
      decision,
      baseUnits: baseInventory.totalUnits,
      headUnits: headInventory.totalUnits,
      headSourceBytes: headInventory.totalSourceBytes,
      provisional: headInventory.provisional,
      durationMs: performance.now() - modeStart,
    });
  }

  return {
    outcomes,
    blockingFindings,
    totalDurationMs: performance.now() - started,
  };
}
