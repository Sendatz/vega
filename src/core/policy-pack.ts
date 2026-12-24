import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import type {
  ArchitectureEnforcement, ArchitecturePolicySpec, Assurance, BlockedCommandRule, CostLimits, CostMetric, EnforcementLevel, FeatureMapEntry, LandingVerdictRule, ModeBudget,
  ModelRequirementSelector, PackLayer, PackMatch, PackOrigin, PatternCheckDefinition, PolicyPackManifest, ProtectedPathRule,
  ResolvedModeBudget, ResolvedPolicySet, ResolvedTestBudget, StackId, TestBudgetAdapter, TestBudgetSpec, TestModeSpec,
  VerifyDriverSpec, VerifyTarget, WithOrigin,
} from '../types.js';
import { ArchitecturePolicyError, enforcesArchitecture, parseArchitecturePolicySpec } from './architecture-policy.js';
import { isStaticCheckTool } from './check-evidence.js';
import { normalizeRepoRelativePath } from './model-catalog.js';
import { normalizeFeaturePath } from './feature-map.js';
import { pathApiFor } from './path-flavor.js';

export const PACK_LAYER_ORDER: readonly PackLayer[] = ['core', 'personal', 'org', 'team', 'product', 'project', 'repo'];

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function isValidSemver(value: string): boolean {
  return SEMVER_PATTERN.test(value);
}

export function compareSemver(a: string, b: string): number {
  const matchA = SEMVER_PATTERN.exec(a);
  const matchB = SEMVER_PATTERN.exec(b);
  if (matchA === null) throw new Error(`Invalid semver: ${a}`);
  if (matchB === null) throw new Error(`Invalid semver: ${b}`);
  for (const index of [1, 2, 3] as const) {
    const diff = Number(matchA[index]) - Number(matchB[index]);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  const preA = matchA[4];
  const preB = matchB[4];
  if (preA === undefined && preB === undefined) return 0;
  if (preA === undefined) return 1;
  if (preB === undefined) return -1;
  const idsA = preA.split('.');
  const idsB = preB.split('.');
  const len = Math.min(idsA.length, idsB.length);
  for (let i = 0; i < len; i++) {
    const idA = idsA[i];
    const idB = idsB[i];
    if (idA === undefined || idB === undefined || idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) return Number(idA) < Number(idB) ? -1 : 1;
    if (numA !== numB) return numA ? -1 : 1;
    return idA < idB ? -1 : 1;
  }
  return idsA.length < idsB.length ? -1 : idsA.length > idsB.length ? 1 : 0;
}

export function assertMinVegaVersion(manifest: PolicyPackManifest, currentVersion: string): void {
  if (manifest.minVegaVersion !== undefined && compareSemver(currentVersion, manifest.minVegaVersion) < 0) {
    throw new Error(
      `Pack ${manifest.id} requires svega >= ${manifest.minVegaVersion} (running ${currentVersion}). Upgrade @sendatz/vega.`,
    );
  }
}

type Validator = (value: unknown, field: string) => void;

const string: Validator = (value, field) => {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
};

const nonEmpty: Validator = (value, field) => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} must be a non-empty string`);
};

const boolean: Validator = (value, field) => {
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`);
};

const positiveInteger: Validator = (value, field) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${field} must be a positive integer`);
  }
};

const nonNegativeInteger: Validator = (value, field) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer`);
  }
};

const semverString: Validator = (value, field) => {
  if (typeof value !== 'string' || !isValidSemver(value)) {
    throw new Error(`${field} must be a valid semver string`);
  }
};

function oneOf(...choices: readonly (string | number)[]): Validator {
  return (value, field) => {
    if (!choices.some((choice) => choice === value)) throw new Error(`${field} must be one of ${choices.join(', ')}`);
  };
}

function arrayOf(validate: Validator): Validator {
  return (value, field) => {
    if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
    for (const [index, item] of value.entries()) validate(item, `${field}[${index}]`);
  };
}

function nonEmptyArrayOf(validate: Validator): Validator {
  return (value, field) => {
    if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
    if (value.length === 0) throw new Error(`${field} must not be empty`);
    for (const [index, item] of value.entries()) validate(item, `${field}[${index}]`);
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function object(
  required: Record<string, Validator>,
  optional: Record<string, Validator> = {},
) {
  return (value: unknown, field: string, additionalFields?: readonly string[]) => {
    if (!isRecord(value)) throw new Error(`${field} must be an object`);
    if (additionalFields !== undefined) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(required, key) && !Object.hasOwn(optional, key) && !additionalFields.includes(key)) {
          throw new Error(`${field}.${key} is not supported`);
        }
      }
    }
    for (const [key, validate] of Object.entries(required)) validate(value[key], `${field}.${key}`);
    for (const [key, validate] of Object.entries(optional)) {
      if (key in value) validate(value[key], `${field}.${key}`);
    }
  };
}

function recordOf(validate: Validator, validateKey?: Validator): Validator {
  return (value, field) => {
    if (!isRecord(value)) throw new Error(`${field} must be an object`);
    for (const [key, item] of Object.entries(value)) {
      validateKey?.(key, `${field} key`);
      validate(item, `${field}.${key}`);
    }
  };
}

const repoRelativeDir: Validator = (value, field) => {
  if (typeof value !== 'string') throw new Error(`${field} must be a non-empty string`);
  const normalized = normalizeRepoRelativePath(value);
  if (!normalized.ok) throw new Error(`${field} is invalid: ${normalized.reason}`);
};

const featureCoveredPath: Validator = (value, field) => {
  if (typeof value !== 'string') throw new Error(`${field} must be a non-empty string`);
  const normalized = normalizeFeaturePath(value);
  if (!normalized.ok) throw new Error(`${field} is invalid: ${normalized.reason}`);
};

const verifyCommand: Validator = (value, field) => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} must be a non-empty string`);
  if (value.includes('\0')) throw new Error(`${field} must not contain NUL bytes`);
};

function normalizeRepoRelativeGlob(value: string, field: string): string {
  if (!value.trim()) throw new Error(`${field} must be a non-empty string`);
  if (value.includes('\0')) throw new Error(`${field} must not contain NUL bytes`);
  const trimmed = value.trim();
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//') || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw new Error(`${field} must be a repository-relative glob`);
  }
  let normalized = trimmed.replaceAll('\\', '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  if (/^[A-Za-z]:/.test(normalized)) throw new Error(`${field} must be a repository-relative glob`);
  if (!normalized || normalized === '.') throw new Error(`${field} must not name the repository root`);
  for (const segment of normalized.split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error(`${field} contains an invalid or escaping path segment`);
    }
  }
  return normalized;
}

const repoRelativeGlob: Validator = (value, field) => {
  if (typeof value !== 'string') throw new Error(`${field} must be a non-empty string`);
  normalizeRepoRelativeGlob(value, field);
};

const verifyDriverList = arrayOf(object({
  id: nonEmpty,
  kind: oneOf('cli', 'web', 'api', 'mobile', 'custom'),
  exercise: verifyCommand,
}, {
  start: verifyCommand,
  diagnose: verifyCommand,
  evidenceGlob: nonEmptyArrayOf(repoRelativeGlob),
  teardown: verifyCommand,
  timeoutMs: positiveInteger,
  envTemplate: recordOf(string),
}));

const verifyFeatureMapList = arrayOf(object({
  id: nonEmpty,
  coveredFiles: nonEmptyArrayOf(featureCoveredPath),
  driverId: nonEmpty,
}, {
  scenario: nonEmpty,
  required: boolean,
}));

const modelRequirementSelector = object({
  source: oneOf('repository', 'pack'),
  id: nonEmpty,
});

const enforcement = oneOf('default', 'locked');
const guardFields = { id: nonEmpty, reason: nonEmpty, suggestedCommand: nonEmpty };
const enforceable = { enforce: enforcement, disabled: boolean };
const envVars = recordOf(string);
const patternCheckList = arrayOf(object({ id: nonEmpty, pattern: nonEmpty, reason: nonEmpty }, {
  ...enforceable,
  isRegex: boolean,
  files: nonEmpty,
  suggestedFix: nonEmpty,
  severity: oneOf('error', 'warn'),
  ratchetMode: oneOf('diff-lines', 'diff-files', 'baseline-fingerprint'),
}));
const passingReviewRule = object({ enabled: boolean }, {
  enforce: enforcement,
  branches: nonEmptyArrayOf(nonEmpty),
});
const verifyTargetList = arrayOf(object({ kind: oneOf('web', 'api', 'cli', 'library') }, {
  startCommand: nonEmpty,
  checkInstructions: nonEmpty,
  launch: nonEmpty,
  smoke: nonEmpty,
  skill: nonEmpty,
}));
const testBudgetAdapters: readonly TestBudgetAdapter[] = [
  'auto', 'node-test', 'jest', 'vitest', 'pytest', 'go-test', 'libtest', 'dart-test', 'generic',
];

const positiveCardinalityMetrics: ReadonlySet<CostMetric> = new Set(['units', 'cases', 'sourceBytes']);

const allCostMetrics: readonly CostMetric[] = [
  'units', 'cases', 'sourceBytes', 'spawnAttempts', 'workerStarts', 'realTimerRequests',
  'requestedDelayMs', 'blockingWaits', 'networkAttempts', 'fsOps', 'fixtureBytes', 'moduleBytes', 'fuel',
];

const unitCostMetrics: readonly CostMetric[] = allCostMetrics.filter((metric) => metric !== 'units');

function validateCostLimits(allowedMetrics: readonly CostMetric[]): Validator {
  const allowed = new Set<string>(allowedMetrics);
  return (value, field) => {
    if (!isRecord(value)) throw new Error(`${field} must be an object`);
    for (const [key, limit] of Object.entries(value)) {
      if (!allowed.has(key)) throw new Error(`${field}.${key} is not supported`);
      const metric = key as CostMetric;
      if (positiveCardinalityMetrics.has(metric)) positiveInteger(limit, `${field}.${key}`);
      else nonNegativeInteger(limit, `${field}.${key}`);
    }
  };
}

const validateBudgetRequire: Validator = (value, field) => {
  const allowed = new Set<string>(allCostMetrics);
  const assuranceValidator = oneOf('observed', 'enforced');
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  for (const [key, req] of Object.entries(value)) {
    if (!allowed.has(key)) throw new Error(`${field}.${key} is not supported`);
    assuranceValidator(req, `${field}.${key}`);
  }
};

const validateModeBudgetEntry = object({}, {
  adapter: oneOf(...testBudgetAdapters),
  existingCases: oneOf('capped', 'nonincreasing'),
  require: validateBudgetRequire,
  unit: validateCostLimits(unitCostMetrics),
  suite: validateCostLimits(allCostMetrics),
});

const validateModeBudget: Validator = (value, field) => {
  validateModeBudgetEntry(value, field, []);
  const mode = value as ModeBudget;
  if (mode.unit !== undefined && mode.suite !== undefined) {
    for (const metric of unitCostMetrics) {
      const unitLimit = mode.unit[metric];
      const suiteLimit = mode.suite[metric];
      if (unitLimit !== undefined && suiteLimit !== undefined && suiteLimit < unitLimit) {
        throw new Error(`${field}.suite.${metric} (${suiteLimit}) cannot be smaller than ${field}.unit.${metric} (${unitLimit})`);
      }
    }
  }
};

const validateTestBudgetField: Validator = (value, field) => {
  const validateOuter = object({
    version: oneOf(1),
    modes: recordOf(validateModeBudget, nonEmpty),
  }, {
    enforce: enforcement,
  });
  validateOuter(value, field, []);
  const spec = value as TestBudgetSpec;
  if (Object.keys(spec.modes).length === 0) {
    throw new Error(`${field}.modes must define at least one mode`);
  }
};

const validateArchitectureField: Validator = (value, field) => {
  try {
    parseArchitecturePolicySpec(value);
  } catch (error) {
    if (error instanceof ArchitecturePolicyError) throw new Error(`${field}: ${error.issues.join('; ')}`);
    throw error;
  }
};

const capabilityFields = {
  policyPreset: oneOf('strict', 'standard', 'off'),
  guard: object({}, {
    protectedPaths: arrayOf(object({ ...guardFields, pattern: nonEmpty }, {
      ...enforceable, matchMode: oneOf('auto', 'prefix', 'glob', 'exact', 'segment'),
    })),
    blockedCommands: arrayOf(object({ ...guardFields, match: nonEmpty }, { ...enforceable, isRegex: boolean })),
    patternChecks: patternCheckList,
    requirePassingReview: passingReviewRule,
    requireLandingVerdict: passingReviewRule,
  }),
  filePatternChecks: patternCheckList,
  checks: arrayOf(object({ id: nonEmpty, command: nonEmpty }, {
    ...enforceable,
    tool: oneOf('tsc', 'vue-tsc', 'js-syntax', 'eslint', 'policy', 'suppression', 'pattern', 'depcruise', 'flutter', 'terraform',
      'custom', 'jest', 'vitest', 'node-test', 'generic-test'),
    parser: oneOf('exit-code', 'vega-json', 'eslint-json', 'tsc', 'depcruise-json', 'sarif'),
    ratchetMode: oneOf('diff-lines', 'diff-files', 'baseline-fingerprint'),
    cwd: nonEmpty, description: string, required: boolean, timeoutMs: positiveInteger,
    evidence: oneOf('static', 'exercise'),
  })),
  tests: recordOf(object({ command: nonEmpty }, {
    ...enforceable, isolatedCommand: nonEmpty, scrubEnv: arrayOf(nonEmpty), env: envVars,
    requireEnvFile: object({ path: nonEmpty, equals: envVars }),
    readOnlyWorktree: boolean, description: string,
  }), nonEmpty),
  testBudget: validateTestBudgetField,
  verify: object({}, {
    config: nonEmpty,
    command: nonEmpty,
    env: envVars,
    timeoutMs: positiveInteger,
    targets: verifyTargetList,
    surfaces: verifyTargetList,
    drivers: verifyDriverList,
    featureMap: verifyFeatureMapList,
  }),
  contract: object({}, { openApiSpec: nonEmpty, routeExtractor: nonEmpty }),
  workflows: arrayOf(object({
    id: nonEmpty, command: nonEmpty, stage: oneOf('pre-build', 'post-build', 'pre-pr'), required: boolean,
  }, { description: string, repoMatch: nonEmpty })),
  skills: arrayOf(object({
    id: nonEmpty, path: nonEmpty, stage: oneOf('pre-build', 'post-build', 'pre-pr', 'scout', 'any'),
  }, { description: string, required: boolean, repoMatch: nonEmpty })),
  conventions: arrayOf(object({
    id: nonEmpty, path: nonEmpty, stage: oneOf('pre-build', 'pre-pr', 'any'),
  }, { description: string, repoMatch: nonEmpty })),
  reviewCriteria: arrayOf(object({
    id: nonEmpty, title: nonEmpty, description: string, severity: oneOf('blocking', 'advisory'),
  }, { enforce: enforcement })),
  formalDir: nonEmpty,
  repositoryModelDirs: arrayOf(repoRelativeDir),
  requiredModelChecks: arrayOf(modelRequirementSelector),
  architecture: validateArchitectureField,
};

export type PolicyPackCapabilities = Pick<PolicyPackManifest, keyof typeof capabilityFields>;

const validateCapabilities = object({}, capabilityFields);

function assertNoAliasConflicts(raw: Record<string, unknown>, field: string): void {
  const guard = isRecord(raw.guard) ? raw.guard : undefined;
  if (Object.hasOwn(raw, 'filePatternChecks') && guard !== undefined && Object.hasOwn(guard, 'patternChecks')) {
    throw new Error(`${field} cannot specify both ${field}.filePatternChecks and ${field}.guard.patternChecks`);
  }
  if (guard !== undefined && Object.hasOwn(guard, 'requirePassingReview') && Object.hasOwn(guard, 'requireLandingVerdict')) {
    throw new Error(
      `${field}.guard cannot specify both ${field}.guard.requirePassingReview and ${field}.guard.requireLandingVerdict`,
    );
  }
  const verify = isRecord(raw.verify) ? raw.verify : undefined;
  if (verify !== undefined && Object.hasOwn(verify, 'targets') && Object.hasOwn(verify, 'surfaces')) {
    throw new Error(`${field}.verify cannot specify both ${field}.verify.targets and ${field}.verify.surfaces`);
  }
  if (verify !== undefined) {
    const listKey = Object.hasOwn(verify, 'targets') ? 'targets' : Object.hasOwn(verify, 'surfaces') ? 'surfaces' : undefined;
    const list = listKey === undefined ? undefined : verify[listKey];
    if (listKey !== undefined && Array.isArray(list)) {
      for (const [index, entry] of list.entries()) {
        if (!isRecord(entry)) continue;
        const itemField = `${field}.verify.${listKey}[${index}]`;
        if (Object.hasOwn(entry, 'startCommand') && Object.hasOwn(entry, 'launch')) {
          throw new Error(`${itemField} cannot specify both ${itemField}.startCommand and ${itemField}.launch`);
        }
        if (Object.hasOwn(entry, 'checkInstructions') && Object.hasOwn(entry, 'smoke')) {
          throw new Error(`${itemField} cannot specify both ${itemField}.checkInstructions and ${itemField}.smoke`);
        }
      }
    }
  }
}

function normalizeVerifyTarget(entry: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(entry, 'launch') && !Object.hasOwn(entry, 'smoke')) return entry;
  const { launch, smoke, ...rest } = entry;
  return {
    ...rest,
    ...(launch === undefined ? {} : { startCommand: launch }),
    ...(smoke === undefined ? {} : { checkInstructions: smoke }),
  };
}

function normalizeCapabilitiesRecord(raw: Record<string, unknown>): Record<string, unknown> {
  let next: Record<string, unknown> | undefined;
  const ensureCopy = (): Record<string, unknown> => {
    next ??= { ...raw };
    return next;
  };

  if (isRecord(raw.guard)) {
    const hasPatternAlias = Object.hasOwn(raw.guard, 'patternChecks');
    const hasLandingAlias = Object.hasOwn(raw.guard, 'requireLandingVerdict');
    if (hasPatternAlias || hasLandingAlias) {
      const { patternChecks, requireLandingVerdict, ...restGuard } = raw.guard;
      const nextGuard: Record<string, unknown> = {
        ...restGuard,
        ...(hasLandingAlias ? { requirePassingReview: requireLandingVerdict } : {}),
      };
      const copy = ensureCopy();
      if (hasPatternAlias) {
        copy.filePatternChecks = patternChecks;
      }
      if (Object.keys(nextGuard).length === 0) {
        delete copy.guard;
      } else {
        copy.guard = nextGuard;
      }
    }
  }

  if (isRecord(raw.verify)) {
    const hasSurfacesAlias = Object.hasOwn(raw.verify, 'surfaces');
    const rawList = hasSurfacesAlias ? raw.verify.surfaces : raw.verify.targets;
    const hasTargetFieldAlias = Array.isArray(rawList)
      && rawList.some((entry) => isRecord(entry) && (Object.hasOwn(entry, 'launch') || Object.hasOwn(entry, 'smoke')));
    if (hasSurfacesAlias || hasTargetFieldAlias) {
      const { surfaces: _surfaces, ...restVerify } = raw.verify;
      const normalizedTargets = Array.isArray(rawList)
        ? rawList.map((entry) => (isRecord(entry) ? normalizeVerifyTarget(entry) : entry))
        : rawList;
      const copy = ensureCopy();
      copy.verify = {
        ...restVerify,
        targets: normalizedTargets,
      };
    }
  }

  return next ?? raw;
}

function assertUniqueIds(values: readonly { id: string }[] | undefined, field: string, label: string): void {
  const seen = new Set<string>();
  for (const value of values ?? []) {
    if (seen.has(value.id)) throw new Error(`${field} contains duplicate ${label} id "${value.id}"`);
    seen.add(value.id);
  }
}

function validateVerifyDeclarations(raw: PolicyPackCapabilities, field: string): void {
  assertUniqueIds(raw.verify?.drivers, `${field}.verify.drivers`, 'driver');
  assertUniqueIds(raw.verify?.featureMap, `${field}.verify.featureMap`, 'feature map');
}

function validateCheckEvidenceDeclarations(raw: PolicyPackCapabilities, field: string): void {
  for (const [index, check] of (raw.checks ?? []).entries()) {
    const tool = check.tool ?? 'custom';
    if (check.evidence === 'exercise' && isStaticCheckTool(tool)) {
      throw new Error(`${field}.checks[${index}].evidence cannot be "exercise" for static tool "${tool}"`);
    }
  }
}

export function assertPolicyPackCapabilities(
  raw: unknown,
  field: string,
  additionalFields: readonly string[],
): asserts raw is PolicyPackCapabilities {
  if (isRecord(raw)) assertNoAliasConflicts(raw, field);
  validateCapabilities(raw, field, additionalFields);
  validateVerifyDeclarations(raw as PolicyPackCapabilities, field);
  validateCheckEvidenceDeclarations(raw as PolicyPackCapabilities, field);
}

export function normalizePolicyPackCapabilities(
  raw: unknown,
  field: string,
  additionalFields: readonly string[],
): PolicyPackCapabilities & Record<string, unknown> {
  if (!isRecord(raw)) throw new Error(`${field} must be an object`);
  assertNoAliasConflicts(raw, field);
  validateCapabilities(raw, field, additionalFields);
  const normalized = normalizeCapabilitiesRecord(raw);
  assertPolicyPackCapabilities(normalized, field, additionalFields);
  for (const rule of normalized.guard?.blockedCommands ?? []) validateRegex(rule);
  for (const rule of normalized.filePatternChecks ?? []) validatePatternCheck(rule);
  return normalized;
}

const matchFields = arrayOf(nonEmpty);
const manifestRequired = {
  version: oneOf(1), id: nonEmpty, name: nonEmpty, scope: oneOf('personal', 'org', 'team', 'product', 'project'),
};
const manifestOptional = {
  ...capabilityFields,
  minVegaVersion: semverString,
  description: string,
  extends: arrayOf(nonEmpty),
  match: object({}, {
    orgs: matchFields, repos: matchFields, paths: matchFields, dependencies: matchFields, files: matchFields,
    stacks: arrayOf(oneOf('node-ts', 'nextjs', 'nestjs', 'vue', 'flutter', 'mcp', 'infra', 'generic')),
  }),
};
const validateManifest = object(manifestRequired, manifestOptional);

const commandRegexes = new WeakMap<BlockedCommandRule, RegExp>();
const patternRegexes = new WeakMap<PatternCheckDefinition, RegExp>();
const MAX_PATTERN_CHECK_LENGTH = 512;

function quantifierFollows(source: string, index: number): number {
  const ch = source[index];
  if (ch === '+' || ch === '*') return source[index + 1] === '?' ? 2 : 1;
  if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}\??/.exec(source.slice(index));
    if (match !== null) {
      const min = Number(match[1]);
      const max = match[2];
      if (max === '' || (max !== undefined ? Number(max) > 1 : min > 1)) return match[0].length;
    }
  }
  return 0;
}

function hasUnsafeRegexStructure(source: string): boolean {
  let inClass = false;
  const groupStack: boolean[] = [];
  let prevWasQuantifier = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === undefined) break;
    if (ch === '\\') {
      const next = source[i + 1];
      if (!inClass && next !== undefined && ((next >= '1' && next <= '9') || next === 'k')) return true;
      i++;
      prevWasQuantifier = false;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === '(') {
      groupStack.push(false);
      prevWasQuantifier = false;
      continue;
    }
    if (ch === ')') {
      const hadInner = groupStack.pop() ?? false;
      const quantLen = quantifierFollows(source, i + 1);
      if (hadInner && quantLen > 0) return true;
      if (hadInner && groupStack.length > 0) groupStack[groupStack.length - 1] = true;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === '|') {
      if (groupStack.length > 0) groupStack[groupStack.length - 1] = true;
      prevWasQuantifier = false;
      continue;
    }
    const quantLen = quantifierFollows(source, i);
    if (quantLen > 0) {
      if (prevWasQuantifier) return true;
      if (groupStack.length > 0) groupStack[groupStack.length - 1] = true;
      prevWasQuantifier = true;
      i += quantLen - 1;
      continue;
    }
    prevWasQuantifier = false;
  }
  return false;
}

export function validatePatternCheck(rule: PatternCheckDefinition): void {
  if (rule.pattern.length > MAX_PATTERN_CHECK_LENGTH) {
    throw new Error(`Pattern check ${rule.id} exceeds maximum length of ${MAX_PATTERN_CHECK_LENGTH} characters`);
  }
  if (!rule.isRegex) return;
  if (hasUnsafeRegexStructure(rule.pattern)) {
    throw new Error(`Unsafe pattern check regex for ${rule.id}: nested quantifiers, quantified alternations, and backreferences are not allowed`);
  }
  try {
    patternRegexes.set(rule, new RegExp(rule.pattern));
  } catch (cause) {
    throw new Error(`Invalid pattern check regex for ${rule.id}`, { cause });
  }
}

export function matchesPatternLine(rule: PatternCheckDefinition, line: string): boolean {
  if (!rule.isRegex) return line.includes(rule.pattern);
  let regex = patternRegexes.get(rule);
  if (regex === undefined) {
    validatePatternCheck(rule);
    regex = patternRegexes.get(rule);
  }
  return regex?.test(line) === true;
}

function validateRegex(rule: BlockedCommandRule): void {
  if (!rule.isRegex) return;
  try {
    commandRegexes.set(rule, new RegExp(rule.match));
  } catch (cause) {
    throw new Error(`Invalid blocked command regex for ${rule.id}`, { cause });
  }
}

export function matchesBlockedCommand(rule: BlockedCommandRule, command: string): boolean {
  return rule.isRegex ? commandRegexes.get(rule)?.test(command) === true : command.includes(rule.match);
}

function assertPolicyPack(raw: unknown): asserts raw is PolicyPackManifest {
  validateManifest(raw, 'pack', []);
}

export function validatePolicyPack(raw: unknown): PolicyPackManifest {
  if (!isRecord(raw)) throw new Error('pack must be an object');
  assertNoAliasConflicts(raw, 'pack');
  validateManifest(raw, 'pack', []);
  const normalized = normalizeCapabilitiesRecord(raw);
  assertPolicyPack(normalized);
  validateVerifyDeclarations(normalized, 'pack');
  validateCheckEvidenceDeclarations(normalized, 'pack');
  for (const rule of normalized.guard?.blockedCommands ?? []) validateRegex(rule);
  for (const rule of normalized.filePatternChecks ?? []) validatePatternCheck(rule);
  return normalized;
}

export interface PackMatchContext {
  readonly org?: string;
  readonly repoName?: string;
  readonly cwd: string;
  readonly stack: StackId;
  readonly dependencies?: readonly string[];
  readonly files?: readonly string[];
}

function normalizePatternPath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globTokenSource(token: string): string {
  switch (token) {
    case '**/': return '(?:.*/)?';
    case '**': return '.*';
    case '*': return '[^/]*';
    case '?': return '[^/]';
  }
  if (token.startsWith('[') && token.length > 1) {
    const characterSet = token.slice(1, -1).replace(/^[!^]/, '^');
    try {
      return `(?!/)${new RegExp(`[${characterSet}]`, 'u').source}`;
    } catch {
      return escapeRegex(token);
    }
  }
  return escapeRegex(token);
}

const selectorTokens = /\*\*\/|\*\*|\*|\?|[.+^${}()|[\]]/g;
const pathGlobTokens = /\*\*\/|\*\*|\*|\?|\[[^\]/]+\]|[.+^${}()|[\]]/g;
const evidenceGlobTokens = new RegExp(`${pathGlobTokens.source}|\\\\`, 'g');

function evidenceTokenSource(token: string): string {
  return token === '\\' ? '\\\\' : globTokenSource(token.replaceAll('\\', '\\\\'));
}

function matchesGlob(pattern: string, value: string, tokens: RegExp, tokenSource = globTokenSource): boolean {
  const source = pattern.replace(tokens, tokenSource);
  return new RegExp(`^(?:${source})$`, 's').test(value);
}

export function matchesPolicyPattern(pattern: string, value: string): boolean {
  return matchesGlob(normalizePatternPath(pattern), normalizePatternPath(value), selectorTokens);
}

export function matchesEvidencePath(pattern: string, relativePath: string): boolean {
  if (pattern.includes('\0') || relativePath.includes('\0')) return false;
  return matchesGlob(pattern.replace(/^\.\//, ''), relativePath, evidenceGlobTokens, evidenceTokenSource);
}

const absolutePatternPath = /^(?:[a-z]:)?\//i;
const windowsAbsolutePath = /^(?:[a-z]:\/|\/\/)/i;
const globSyntax = /[*?\[]/;

function lowerDrive(path: string): string {
  return path.replace(/^[A-Z]:\//, (drive) => drive.toLowerCase());
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalPath(parent), basename(path));
  }
}

export function matchesProtectedPath(
  rule: Pick<ProtectedPathRule, 'pattern' | 'matchMode'>,
  filePath: string,
  repoRoot?: string,
): boolean {
  const pattern = lowerDrive(normalizePatternPath(rule.pattern));
  const normalizedPath = lowerDrive(normalizePatternPath(filePath));
  const pathApi = windowsAbsolutePath.test(normalizedPath) ? win32 : posix;
  const path = normalizePatternPath(pathApi.normalize(normalizedPath));
  const absolutePattern = absolutePatternPath.test(pattern);
  const mode = rule.matchMode ?? 'auto';
  const matches = (candidate: string): boolean => {
    if (mode === 'exact') return candidate === pattern;
    if (mode === 'segment') return candidate.split('/').includes(pattern);
    if (mode === 'glob' || (mode === 'auto' && globSyntax.test(pattern))) {
      return matchesGlob(pattern, candidate, pathGlobTokens)
        || (repoRoot === undefined && absolutePatternPath.test(candidate) && !absolutePattern
          && matchesGlob(`**/${pattern}`, candidate, pathGlobTokens));
    }
    const directory = pattern.endsWith('/') ? pattern : `${pattern}/`;
    return mode === 'prefix' || absolutePattern
      ? `${candidate}/`.startsWith(directory)
      : `/${candidate}/`.includes(`/${directory}`);
  };
  if (repoRoot === undefined || absolutePattern || !pathApi.isAbsolute(path)) return matches(path);
  const root = lowerDrive(normalizePatternPath(repoRoot));
  if (windowsAbsolutePath.test(root) !== (pathApi === win32)) return false;
  const matchesRelative = (base: string, candidate: string): boolean => {
    const relative = normalizePatternPath(pathApi.relative(base, candidate));
    return relative !== '..' && !relative.startsWith('../') && !pathApi.isAbsolute(relative) && matches(relative);
  };
  if (matchesRelative(root, path)) return true;
  if (pathApi === posix || process.platform === 'win32') {
    return matchesRelative(canonicalPath(resolve(root)), canonicalPath(path));
  }
  return false;
}

function matchesValues(patterns: readonly string[] | undefined, ...values: readonly string[]): boolean {
  return !patterns?.length || patterns.some((pattern) => values.some((value) => matchesPolicyPattern(pattern, value)));
}

export function matchesPack(pack: PolicyPackManifest, context: PackMatchContext): boolean {
  const selector = pack.match;
  if (!selector) return true;
  const orgs = context.org === undefined ? [] : [context.org];
  const repos = context.repoName === undefined ? [] : [context.repoName];
  if (context.org !== undefined && context.repoName !== undefined) repos.push(`${context.org}/${context.repoName}`);
  return matchesValues(selector.orgs, ...orgs)
    && matchesValues(selector.repos, ...repos)
    && matchesValues(selector.paths, context.cwd)
    && matchesValues(selector.stacks, context.stack)
    && matchesValues(selector.dependencies, ...(context.dependencies ?? []))
    && matchesValues(selector.files, ...(context.files ?? []));
}

export function createCoreDefaultRules(): readonly BlockedCommandRule[] {
  return [
    {
      id: 'core/no-force-push',
      match: String.raw`\bgit\b[^\n;&|]*\bpush\b[^\n;&|]*\s(?:--force(?:-with-lease)?(?:=\S+)?|-f|\+\S+)(?=$|\s|[;&|])`,
      isRegex: true,
      enforce: 'locked',
      reason: 'Force-pushing can overwrite remote history.',
      suggestedCommand: 'git push',
    },
    {
      id: 'core/no-destructive-terraform',
      match: String.raw`\bterraform\b(?:\s+-chdir=\S+)?\s+(?:apply|destroy|import|state|taint)\b`,
      isRegex: true,
      enforce: 'locked',
      reason: 'This Terraform operation can modify infrastructure or state.',
      suggestedCommand: 'terraform plan',
    },
  ];
}

export interface PolicyPackEntry {
  readonly manifest: PolicyPackManifest;
  readonly source: string;
  readonly layer?: Exclude<PackLayer, 'core'>;
  readonly packDir?: string;
  readonly sha256?: string;
}

export function expandPackVars(value: string, packDir?: string): string {
  return packDir === undefined ? value : value.replaceAll('${packDir}', () => packDir);
}

export function resolvePackPath(value: string, packDir?: string): string {
  if (packDir === undefined) return value;
  const pathApi = pathApiFor(packDir);
  const directory = pathApi.resolve(packDir);
  const expanded = expandPackVars(value, directory);
  if (!isAbsolute(expanded) && !win32.isAbsolute(expanded)) return pathApi.resolve(directory, expanded);
  return pathApiFor(expanded) === win32 ? win32.normalize(expanded) : expanded;
}

export interface MergePolicyPackOptions {
  readonly context?: PackMatchContext;
  readonly policyPreset?: ResolvedPolicySet['policyPreset'];
  readonly overlay?: Partial<Omit<PolicyPackManifest, 'version' | 'scope'>> & { readonly source?: string };
  readonly currentVersion?: string;
}

const coreOrigin: PackOrigin = { packId: 'core', scope: 'core', source: 'builtin:core' };

type Enforceable = { readonly enforce?: ArchitectureEnforcement; readonly disabled?: boolean };
type PolicyItem = Enforceable & { readonly id: string };

const governanceLayers: ReadonlySet<PackLayer> = new Set(['core', 'org', 'team', 'product']);

function canReplace(
  previous: WithOrigin<Enforceable> | undefined,
  incoming: Enforceable,
  origin: PackOrigin,
): boolean {
  if (previous?.enforce !== 'locked' || !governanceLayers.has(previous.origin.scope)) return true;
  return previous.origin.scope !== 'core' && governanceLayers.has(origin.scope)
    && incoming.enforce === 'locked' && !incoming.disabled;
}

function mergeItems<T extends PolicyItem>(
  before: readonly WithOrigin<T>[],
  items: readonly T[] | undefined,
  origin: PackOrigin,
): readonly WithOrigin<T>[] {
  if (!items?.length) return before;
  const merged = new Map(before.map((item) => [item.id, item]));
  for (const item of items) {
    if (canReplace(merged.get(item.id), item, origin)) merged.set(item.id, { ...item, origin });
  }
  return [...merged.values()].filter((item) => !item.disabled);
}

function mergeTestModes(
  before: ResolvedPolicySet['tests'],
  modes: Readonly<Record<string, TestModeSpec>> | undefined,
  origin: PackOrigin,
): ResolvedPolicySet['tests'] {
  if (modes === undefined) return before;
  const merged = new Map(Object.entries(before));
  for (const [name, mode] of Object.entries(modes)) {
    if (!canReplace(merged.get(name), mode, origin)) continue;
    if (mode.disabled) merged.delete(name);
    else merged.set(name, {
      ...mode, origin, command: expandPackVars(mode.command, origin.packDir),
      ...(mode.isolatedCommand === undefined ? {} : { isolatedCommand: expandPackVars(mode.isolatedCommand, origin.packDir) }),
    });
  }
  return Object.fromEntries(merged);
}

function mergeCostLimits(before: CostLimits | undefined, incoming: CostLimits | undefined): CostLimits | undefined {
  if (before === undefined) return incoming === undefined ? undefined : { ...incoming };
  if (incoming === undefined) return before;
  const merged: Partial<Record<CostMetric, number>> = { ...before };
  for (const metric of allCostMetrics) {
    const prev = before[metric];
    const next = incoming[metric];
    if (next === undefined) continue;
    merged[metric] = prev === undefined ? next : Math.min(prev, next);
  }
  return merged;
}

function mergeRequireMap(
  before: Readonly<Partial<Record<CostMetric, Assurance>>> | undefined,
  incoming: Readonly<Partial<Record<CostMetric, Assurance>>> | undefined,
): Readonly<Partial<Record<CostMetric, Assurance>>> | undefined {
  if (before === undefined) return incoming === undefined ? undefined : { ...incoming };
  if (incoming === undefined) return before;
  const merged: Partial<Record<CostMetric, Assurance>> = { ...before };
  for (const metric of allCostMetrics) {
    const prev = before[metric];
    const next = incoming[metric];
    if (next === undefined) continue;
    merged[metric] = prev === 'enforced' || next === 'enforced' ? 'enforced' : 'observed';
  }
  return merged;
}

function mergeTestBudget(
  before: ResolvedTestBudget | undefined,
  incoming: TestBudgetSpec | undefined,
  origin: PackOrigin,
): ResolvedTestBudget | undefined {
  if (incoming === undefined) return before;
  const incomingLocked = incoming.enforce === 'locked' && governanceLayers.has(origin.scope);
  const enforce: EnforcementLevel = before?.enforce === 'locked' || incomingLocked ? 'locked' : (incoming.enforce ?? before?.enforce ?? 'default');
  const modes = new Map<string, ResolvedModeBudget>(Object.entries(before?.modes ?? {}));
  for (const [modeName, nextMode] of Object.entries(incoming.modes)) {
    const prevMode = modes.get(modeName);
    const prevAdapter = prevMode?.adapter;
    const nextAdapter = nextMode.adapter;
    let adapter: TestBudgetAdapter | undefined = prevAdapter ?? nextAdapter;
    if (prevAdapter !== undefined && prevAdapter !== 'auto' && nextAdapter !== undefined && nextAdapter !== 'auto' && prevAdapter !== nextAdapter) {
      throw new Error(`Conflicting testBudget adapter for mode "${modeName}": "${prevAdapter}" vs "${nextAdapter}"`);
    }
    if ((prevAdapter === undefined || prevAdapter === 'auto') && nextAdapter !== undefined) {
      adapter = nextAdapter;
    }
    const existingCases = prevMode?.existingCases === 'nonincreasing' || nextMode.existingCases === 'nonincreasing'
      ? 'nonincreasing'
      : (nextMode.existingCases ?? prevMode?.existingCases);
    const requireMap = mergeRequireMap(prevMode?.require, nextMode.require);
    const unit = mergeCostLimits(prevMode?.unit, nextMode.unit);
    const suite = mergeCostLimits(prevMode?.suite, nextMode.suite);
    if (unit !== undefined && suite !== undefined) {
      for (const metric of unitCostMetrics) {
        const u = unit[metric];
        const s = suite[metric];
        if (u !== undefined && s !== undefined && s < u) {
          throw new Error(`Merged testBudget.modes.${modeName}.suite.${metric} (${s}) is smaller than unit.${metric} (${u})`);
        }
      }
    }
    modes.set(modeName, {
      ...(adapter === undefined ? {} : { adapter }),
      ...(existingCases === undefined ? {} : { existingCases }),
      ...(requireMap === undefined ? {} : { require: requireMap }),
      ...(unit === undefined ? {} : { unit }),
      ...(suite === undefined ? {} : { suite }),
      origins: [...(prevMode?.origins ?? []), origin],
      locked: (prevMode?.locked ?? false) || incomingLocked,
    });
  }
  return {
    version: 1,
    enforce,
    modes: Object.fromEntries(modes),
    origins: [...(before?.origins ?? []), origin],
  };
}

function mergeLandingRule(
  before: ResolvedPolicySet['landing'],
  incoming: LandingVerdictRule | undefined,
  origin: PackOrigin,
): ResolvedPolicySet['landing'] {
  if (incoming === undefined) return before;
  if (before !== undefined && !canReplace(before, { enforce: incoming.enforce ?? 'default', disabled: !incoming.enabled }, origin)) {
    return before;
  }
  return {
    enabled: incoming.enabled,
    enforce: incoming.enforce ?? 'default',
    ...(incoming.branches === undefined ? {} : { branches: [...incoming.branches] }),
    origin,
  };
}

function mergeArchitecturePolicy(
  before: ResolvedPolicySet['architecture'],
  incoming: ArchitecturePolicySpec | undefined,
  origin: PackOrigin,
): ResolvedPolicySet['architecture'] {
  if (incoming === undefined) return before;
  const parsed = parseArchitecturePolicySpec(incoming);
  return canReplace(before, parsed, origin) ? { ...parsed, origin } : before;
}

function mergeVerifyTargets(
  before: readonly VerifyTarget[] | undefined,
  incoming: readonly VerifyTarget[] | undefined,
): readonly VerifyTarget[] | undefined {
  if (incoming === undefined) return before;
  const merged = new Map((before ?? []).map((target) => [target.kind, target]));
  for (const target of incoming) merged.set(target.kind, target);
  return [...merged.values()];
}

function mergeVerifyDrivers(
  before: readonly WithOrigin<VerifyDriverSpec>[] | undefined,
  incoming: readonly VerifyDriverSpec[] | undefined,
  origin: PackOrigin,
): readonly WithOrigin<VerifyDriverSpec>[] | undefined {
  if (incoming === undefined) return before;
  const merged = new Map((before ?? []).map((driver) => [driver.id, driver]));
  for (const driver of incoming) {
    merged.set(driver.id, {
      id: driver.id,
      kind: driver.kind,
      exercise: expandPackVars(driver.exercise, origin.packDir),
      ...(driver.start === undefined ? {} : { start: expandPackVars(driver.start, origin.packDir) }),
      ...(driver.diagnose === undefined ? {} : { diagnose: expandPackVars(driver.diagnose, origin.packDir) }),
      ...(driver.evidenceGlob === undefined ? {} : {
        evidenceGlob: driver.evidenceGlob.map((pattern, index) =>
          normalizeRepoRelativeGlob(pattern, `pack.verify.drivers.${driver.id}.evidenceGlob[${index}]`)),
      }),
      ...(driver.teardown === undefined ? {} : { teardown: expandPackVars(driver.teardown, origin.packDir) }),
      ...(driver.timeoutMs === undefined ? {} : { timeoutMs: driver.timeoutMs }),
      ...(driver.envTemplate === undefined ? {} : { envTemplate: { ...driver.envTemplate } }),
      origin,
    });
  }
  return [...merged.values()];
}

function normalizeFeatureCoveredFiles(entry: FeatureMapEntry): readonly string[] {
  const normalized = entry.coveredFiles.map((rawPath) => {
    const path = normalizeFeaturePath(rawPath);
    if (!path.ok) throw new Error(`pack.verify.featureMap entry "${entry.id}" has invalid coveredFiles path: ${path.reason}`);
    return path.path;
  });
  return [...new Set(normalized)];
}

function mergeFeatureMapEntries(
  before: readonly WithOrigin<FeatureMapEntry>[] | undefined,
  incoming: readonly FeatureMapEntry[] | undefined,
  origin: PackOrigin,
): readonly WithOrigin<FeatureMapEntry>[] | undefined {
  if (incoming === undefined) return before;
  const merged = new Map((before ?? []).map((entry) => [entry.id, entry]));
  for (const entry of incoming) {
    merged.set(entry.id, { ...entry, coveredFiles: normalizeFeatureCoveredFiles(entry), origin });
  }
  return [...merged.values()];
}

function validateResolvedVerifyFeatureMap(verify: ResolvedPolicySet['verify']): void {
  if (verify?.featureMap === undefined) return;
  const driverIds = new Set((verify.drivers ?? []).map((driver) => driver.id));
  for (const entry of verify.featureMap) {
    if (!driverIds.has(entry.driverId)) {
      throw new Error(`pack.verify.featureMap entry "${entry.id}" references unknown verify driver "${entry.driverId}". Declare the driver in verify.drivers.`);
    }
  }
}

function mergeRepositoryModelDirs(
  existing: readonly WithOrigin<{ readonly dir: string }>[],
  incoming: readonly string[] | undefined,
  origin: PackOrigin,
): readonly WithOrigin<{ readonly dir: string }>[] {
  if (incoming === undefined || incoming.length === 0) return existing;
  const seen = new Set(existing.map((entry) => entry.dir));
  const next = [...existing];
  for (const rawDir of incoming) {
    const normalized = normalizeRepoRelativePath(rawDir);
    if (!normalized.ok || seen.has(normalized.path)) continue;
    seen.add(normalized.path);
    next.push({ dir: normalized.path, origin });
  }
  return next;
}

function mergeRequiredModelChecks(
  existing: readonly WithOrigin<ModelRequirementSelector>[],
  incoming: readonly ModelRequirementSelector[] | undefined,
  origin: PackOrigin,
): readonly WithOrigin<ModelRequirementSelector>[] {
  if (incoming === undefined || incoming.length === 0) return existing;
  const keyOf = (entry: WithOrigin<ModelRequirementSelector>): string =>
    entry.source === 'pack' ? `pack:${entry.origin.packId}:${entry.id}` : `repository:${entry.id}`;
  const seen = new Set(existing.map(keyOf));
  const next = [...existing];
  for (const selector of incoming) {
    const withOrigin: WithOrigin<ModelRequirementSelector> = {
      source: selector.source,
      id: selector.id.trim(),
      origin,
    };
    const key = keyOf(withOrigin);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(withOrigin);
  }
  return next;
}

export function mergePolicyPacks(
  entries: readonly PolicyPackEntry[],
  options: MergePolicyPackOptions = {},
): ResolvedPolicySet {
  const defaults = createCoreDefaultRules().map((rule) => ({ ...rule, origin: coreOrigin }));
  const base: ResolvedPolicySet = {
    packs: [{ id: coreOrigin.packId, name: 'Core defaults', scope: coreOrigin.scope, source: 'builtin:core' }],
    policyPreset: options.policyPreset ?? 'standard',
    protectedPaths: [],
    blockedCommands: defaults,
    patternChecks: [],
    checks: [],
    tests: {},
    workflows: [],
    skills: [],
    conventions: [],
    reviewCriteria: [],
    lockedRuleIds: [],
    formalDirs: [],
    repositoryModelDirs: [],
    requiredModelChecks: [],
  };
  const ordered = entries.map((entry) => ({
    ...entry, manifest: validatePolicyPack(entry.manifest), layer: entry.layer ?? entry.manifest.scope,
  }))
    .filter(({ manifest }) => options.context === undefined || matchesPack(manifest, options.context))
    .sort((a, b) => PACK_LAYER_ORDER.indexOf(a.layer) - PACK_LAYER_ORDER.indexOf(b.layer));
  if (options.currentVersion !== undefined) {
    for (const { manifest } of ordered) assertMinVegaVersion(manifest, options.currentVersion);
  }
  if (options.overlay) {
    const { source = 'repo:overlay', ...overlay } = options.overlay;
    const fields = Object.entries(overlay)
      .filter(([key]) => Object.hasOwn(manifestRequired, key) || Object.hasOwn(manifestOptional, key));
    const manifest = validatePolicyPack({
      id: 'repo', name: 'Repository overlay', ...Object.fromEntries(fields), version: 1, scope: 'project',
    });
    ordered.push({ manifest, source, layer: 'repo' });
  }
  const merged = ordered.reduce((resolved, { manifest, layer, source, packDir, sha256 }): ResolvedPolicySet => {
    const directory = packDir === undefined ? {} : { packDir };
    const origin: PackOrigin = { packId: manifest.id, scope: layer, source, ...directory };
    const pack = { id: manifest.id, name: manifest.name, scope: layer, source, ...directory,
      ...(sha256 === undefined ? {} : { sha256 }) };
    const expand = (value: string) => expandPackVars(value, packDir);
    const asset = (value: string) => resolvePackPath(value, packDir);
    const { verify, contract } = manifest;
    return {
      ...resolved,
      packs: [...resolved.packs, pack],
      policyPreset: manifest.policyPreset ?? resolved.policyPreset,
      protectedPaths: mergeItems(resolved.protectedPaths, manifest.guard?.protectedPaths, origin),
      blockedCommands: mergeItems(resolved.blockedCommands, manifest.guard?.blockedCommands, origin),
      patternChecks: mergeItems(resolved.patternChecks, manifest.filePatternChecks, origin),
      ...(() => {
        const landing = mergeLandingRule(resolved.landing, manifest.guard?.requirePassingReview, origin);
        return landing === undefined ? {} : { landing };
      })(),
      checks: mergeItems(resolved.checks, manifest.checks?.map((check) => ({
        ...check, command: expand(check.command),
        ...(check.cwd === undefined ? {} : { cwd: expand(check.cwd) }),
      })), origin),
      tests: mergeTestModes(resolved.tests, manifest.tests, origin),
      ...(() => {
        const testBudget = mergeTestBudget(resolved.testBudget, manifest.testBudget, origin);
        return testBudget === undefined ? {} : { testBudget };
      })(),
      ...(() => {
        const architecture = mergeArchitecturePolicy(resolved.architecture, manifest.architecture, origin);
        return architecture === undefined ? {} : { architecture };
      })(),
      ...(verify === undefined ? {} : { verify: {
        ...resolved.verify,
        origin,
        ...(verify.config === undefined ? {} : { config: asset(verify.config) }),
        ...(verify.command === undefined ? {} : { command: expand(verify.command) }),
        ...(verify.env === undefined ? {} : { env: verify.env }),
        ...(verify.timeoutMs === undefined ? {} : { timeoutMs: verify.timeoutMs }),
        ...(() => {
          const targets = mergeVerifyTargets(resolved.verify?.targets, verify.targets);
          return targets === undefined ? {} : { targets };
        })(),
        ...(() => {
          const drivers = mergeVerifyDrivers(resolved.verify?.drivers, verify.drivers, origin);
          return drivers === undefined ? {} : { drivers };
        })(),
        ...(() => {
          const featureMap = mergeFeatureMapEntries(resolved.verify?.featureMap, verify.featureMap, origin);
          return featureMap === undefined ? {} : { featureMap };
        })(),
      } }),
      ...(contract === undefined ? {} : { contract: {
        ...resolved.contract, ...contract, origin,
        ...(contract.openApiSpec === undefined ? {} : { openApiSpec: asset(contract.openApiSpec) }),
        ...(contract.routeExtractor === undefined ? {} : { routeExtractor: expand(contract.routeExtractor) }),
      } }),
      workflows: mergeItems(resolved.workflows, manifest.workflows, origin),
      skills: mergeItems(resolved.skills, manifest.skills?.map((skill) => ({ ...skill, path: asset(skill.path) })), origin),
      conventions: mergeItems(resolved.conventions, manifest.conventions?.map((item) => ({ ...item, path: asset(item.path) })), origin),
      reviewCriteria: mergeItems(resolved.reviewCriteria, manifest.reviewCriteria, origin),
      formalDirs: manifest.formalDir === undefined ? resolved.formalDirs : [...resolved.formalDirs, { dir: asset(manifest.formalDir), origin }],
      repositoryModelDirs: mergeRepositoryModelDirs(resolved.repositoryModelDirs, manifest.repositoryModelDirs, origin),
      requiredModelChecks: mergeRequiredModelChecks(resolved.requiredModelChecks, manifest.requiredModelChecks, origin),
    };
  }, base);
  for (const rule of merged.blockedCommands) validateRegex(rule);
  for (const rule of merged.patternChecks) validatePatternCheck(rule);
  validateResolvedVerifyFeatureMap(merged.verify);
  const rules = [...merged.blockedCommands, ...merged.protectedPaths, ...merged.patternChecks, ...merged.reviewCriteria, ...merged.checks];
  const lockedRules = rules.filter((rule) => rule.enforce === 'locked').map((rule) => rule.id);
  const lockedModes = Object.entries(merged.tests)
    .filter(([, mode]) => mode.enforce === 'locked')
    .map(([name]) => `test:${name}`);
  const lockedBudgets = Object.entries(merged.testBudget?.modes ?? {})
    .filter(([, mode]) => mode.locked)
    .map(([name]) => `test-budget:${name}`);
  const lockedLanding = merged.landing?.enforce === 'locked' ? ['landing/required'] : [];
  const lockedArchitecture = merged.architecture?.enforce === 'locked' ? ['architecture/policy'] : [];
  return {
    ...merged,
    lockedRuleIds: [...new Set([...lockedRules, ...lockedModes, ...lockedBudgets, ...lockedLanding, ...lockedArchitecture])],
  };
}

export function formatPolicyExplainText(resolved: ResolvedPolicySet): string {
  const lines = [`Policy preset: ${resolved.policyPreset}`, 'Packs:'];
  for (const pack of resolved.packs) lines.push(`  ${pack.scope} ${pack.id} (${pack.source})`);
  const describe = (label: string, { origin, enforce }: WithOrigin<{ readonly enforce?: ArchitectureEnforcement }>) =>
    `  ${label} (${origin.scope}/${origin.packId}${enforce === 'locked' ? ', locked' : ''})`;
  const checks = resolved.checks.map((check) => {
    const tags = [
      check.parser && `parser=${check.parser}`,
      check.ratchetMode && `ratchetMode=${check.ratchetMode}`,
      check.evidence && `evidence=${check.evidence}`,
    ];
    return describe([check.id, check.command, ...tags.filter(Boolean)].join(' '), check);
  });
  const tests = Object.entries(resolved.tests).map(([name, mode]) => {
    const tags = [
      mode.scrubEnv?.length ? `scrubEnv=${mode.scrubEnv.join(',')}` : undefined,
      mode.isolatedCommand && 'isolated',
      mode.readOnlyWorktree && 'read-only',
    ];
    return describe([name, mode.command, ...tags.filter(Boolean)].join(' '), mode);
  });
  const testBudgets = Object.entries(resolved.testBudget?.modes ?? {}).map(([name, mode]) => {
    const formatLimits = (prefix: string, limits: CostLimits | undefined) =>
      limits === undefined ? [] : Object.entries(limits).map(([k, v]) => `${prefix}.${k}=${v}`);
    const parts = [
      name,
      mode.adapter && `adapter=${mode.adapter}`,
      mode.existingCases && `existingCases=${mode.existingCases}`,
      ...formatLimits('unit', mode.unit),
      ...formatLimits('suite', mode.suite),
    ].filter(Boolean);
    const originLabels = mode.origins.map((o) => `${o.scope}/${o.packId}`).join(', ');
    return `  ${parts.join(' ')} (${originLabels}${mode.locked ? ', locked' : ''})`;
  });
  const { architecture, verify, contract } = resolved;
  const verifyFields = verify === undefined ? [] : [
    verify.config && describe(`config ${verify.config}`, verify),
    verify.command && describe(`command ${verify.command}`, verify),
    verify.env && describe(`env ${Object.keys(verify.env).join(', ')}`, verify),
    verify.timeoutMs === undefined ? undefined : describe(`timeoutMs ${verify.timeoutMs}`, verify),
    ...(verify.targets ?? []).map((target) => {
      const parts = [
        `target ${target.kind}`,
        target.startCommand && `startCommand=${target.startCommand}`,
        target.checkInstructions && `checkInstructions=${target.checkInstructions}`,
        target.skill && `skill=${target.skill}`,
      ].filter(Boolean);
      return describe(parts.join(' '), verify);
    }),
    ...(verify.drivers ?? []).map((driver) => {
      const parts = [
        `driver ${driver.id}`,
        `kind=${driver.kind}`,
        `exercise=${driver.exercise}`,
        driver.timeoutMs !== undefined && `timeoutMs=${driver.timeoutMs}`,
      ].filter(Boolean);
      return describe(parts.join(' '), driver);
    }),
    ...(verify.featureMap ?? []).map((entry) => {
      const parts = [
        `feature ${entry.id}`,
        `driver=${entry.driverId}`,
        `coveredFiles=${entry.coveredFiles.join(',')}`,
        entry.required === true && 'required',
      ].filter(Boolean);
      return describe(parts.join(' '), entry);
    }),
  ].filter((line) => line !== undefined);
  const contractFields = contract === undefined ? [] : [
    contract.openApiSpec && describe(`openApiSpec ${contract.openApiSpec}`, contract),
    contract.routeExtractor && describe(`routeExtractor ${contract.routeExtractor}`, contract),
  ].filter((line) => line !== undefined);
  const sections = [
    ['Blocked commands:', resolved.blockedCommands.map((rule) => describe(`${rule.id} ${rule.match}`, rule))],
    ['Protected paths:', resolved.protectedPaths.map((rule) => describe(`${rule.id} ${rule.pattern}`, rule))],
    ['Pattern checks:', resolved.patternChecks.map((rule) => {
      const tags = [
        rule.files && `files=${rule.files}`,
        rule.isRegex && 'regex',
        rule.ratchetMode && `ratchetMode=${rule.ratchetMode}`,
      ].filter(Boolean);
      return describe([rule.id, rule.pattern, ...tags].join(' '), rule);
    })],
    ['Checks:', checks],
    ['Tests:', tests],
    ['Test budgets:', testBudgets],
    ['Architecture:', architecture === undefined ? [] : [
      describe(`${architecture.modules.length} modules, ${architecture.retired.length} retired exports`, architecture),
    ]],
    ['Verify:', verifyFields],
    ['Contract:', contractFields],
    ['Workflows:', resolved.workflows.map((hook) => describe(`${hook.id} ${hook.command}`, hook))],
    ['Skills:', resolved.skills.map((skill) => describe(`${skill.id} ${skill.path}`, skill))],
    ['Conventions:', resolved.conventions.map((item) => describe(`${item.id} ${item.path}`, item))],
    ['Review criteria:', resolved.reviewCriteria.map((criterion) => describe(`${criterion.id} ${criterion.title}`, criterion))],
    ['Formal directories:', resolved.formalDirs.map((dir) => describe(dir.dir, dir))],
    ['Repository model directories:', resolved.repositoryModelDirs.map((dir) => describe(dir.dir, dir))],
    ['Required model checks:', resolved.requiredModelChecks.map((req) => describe(`${req.source}:${req.id}`, req))],
  ] satisfies readonly (readonly [string, readonly string[]])[];
  for (const [heading, items] of sections) if (items.length) lines.push(heading, ...items);
  if (resolved.landing !== undefined) {
    const origin = `${resolved.landing.origin.scope}/${resolved.landing.origin.packId}`;
    const branches = resolved.landing.branches?.join(', ') ?? 'default branch';
    lines.push(resolved.landing.enabled
      ? `Protected branch review: required on ${branches} (${origin}, ${resolved.landing.enforce})`
      : `Protected branch review: disabled (${origin}, ${resolved.landing.enforce})`);
  }
  return lines.join('\n');
}

export function hasPackMatch(match: PackMatch | undefined): boolean {
  if (match === undefined) return false;
  return Boolean(
    match.orgs?.length || match.repos?.length || match.paths?.length
    || match.stacks?.length || match.dependencies?.length || match.files?.length,
  );
}

export function countLockedManifestRules(manifest: PolicyPackManifest): number {
  const rules: readonly Enforceable[] = [
    ...(manifest.guard?.blockedCommands ?? []),
    ...(manifest.guard?.protectedPaths ?? []),
    ...(manifest.filePatternChecks ?? []),
    ...(manifest.guard?.requirePassingReview === undefined ? [] : [manifest.guard.requirePassingReview]),
    ...(manifest.reviewCriteria ?? []),
    ...(manifest.checks ?? []),
    ...Object.values(manifest.tests ?? {}),
    ...(manifest.architecture !== undefined && enforcesArchitecture(manifest.architecture) ? [manifest.architecture] : []),
  ];
  const budgetLocks = manifest.testBudget?.enforce === 'locked' ? Object.keys(manifest.testBudget.modes).length : 0;
  return rules.filter((rule) => rule.enforce === 'locked' && !rule.disabled).length + budgetLocks;
}

export function scaffoldPolicyPack(
  options: Pick<PolicyPackManifest, 'id' | 'name' | 'scope' | 'description' | 'extends' | 'match'>,
): PolicyPackManifest {
  if (options.scope === 'project' && !hasPackMatch(options.match)) {
    throw new Error('A project pack must name its repository. Pass --match-repo <org>/<repo>, or run this inside the repository.');
  }
  return validatePolicyPack({ version: 1, ...options });
}
