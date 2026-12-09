import type {
  BootstrapProposal,
  BootstrapState,
  PackMigrationResult,
  PackMigrationStep,
  PackRegistration,
  PolicyPackManifest,
  UpgradeFinding,
} from '../types.js';
import {
  assertMinVegaVersion,
  compareSemver,
  hasPackMatch,
  isValidSemver,
  validatePolicyPack,
} from './policy-pack.js';

export { assertMinVegaVersion, compareSemver, isValidSemver };

export const CURRENT_PACK_SCHEMA_VERSION = 1;

export const PACK_MIGRATIONS: readonly PackMigrationStep[] = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasAnyMatchSelector(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const nonEmptyArray = (field: unknown): boolean => Array.isArray(field) && field.length > 0;
  return nonEmptyArray(value.orgs)
    || nonEmptyArray(value.repos)
    || nonEmptyArray(value.paths)
    || nonEmptyArray(value.stacks)
    || nonEmptyArray(value.dependencies)
    || nonEmptyArray(value.files);
}

export interface MigratePackManifestOptions {
  readonly repoIdentity?: string;
  readonly steps?: readonly PackMigrationStep[];
}

function detectPrereleaseAliases(raw: Record<string, unknown>): readonly string[] {
  const aliases: string[] = [];
  if (isRecord(raw.guard)) {
    if (Object.hasOwn(raw.guard, 'requireLandingVerdict')) aliases.push('guard.requireLandingVerdict');
    if (Object.hasOwn(raw.guard, 'patternChecks')) aliases.push('guard.patternChecks');
  }
  if (isRecord(raw.verify)) {
    if (Object.hasOwn(raw.verify, 'surfaces')) aliases.push('verify.surfaces');
    const rawList = Object.hasOwn(raw.verify, 'surfaces') ? raw.verify.surfaces : raw.verify.targets;
    if (Array.isArray(rawList)) {
      if (rawList.some((entry) => isRecord(entry) && Object.hasOwn(entry, 'launch'))) {
        aliases.push('verify.targets[].launch');
      }
      if (rawList.some((entry) => isRecord(entry) && Object.hasOwn(entry, 'smoke'))) {
        aliases.push('verify.targets[].smoke');
      }
    }
  }
  return aliases;
}

function migratePrereleaseAliases(current: Record<string, unknown>, changes: string[]): Record<string, unknown> {
  let next = current;

  if (isRecord(next.guard)) {
    const hasLandingAlias = Object.hasOwn(next.guard, 'requireLandingVerdict');
    const hasPatternAlias = Object.hasOwn(next.guard, 'patternChecks');
    if (hasLandingAlias && Object.hasOwn(next.guard, 'requirePassingReview')) {
      throw new Error('pack.guard cannot specify both pack.guard.requirePassingReview and pack.guard.requireLandingVerdict');
    }
    if (hasPatternAlias && Object.hasOwn(next, 'filePatternChecks')) {
      throw new Error('pack cannot specify both pack.filePatternChecks and pack.guard.patternChecks');
    }
    if (hasLandingAlias || hasPatternAlias) {
      const { requireLandingVerdict, patternChecks, ...restGuard } = next.guard;
      const nextGuard: Record<string, unknown> = { ...restGuard };
      next = { ...next };
      if (hasLandingAlias) {
        nextGuard.requirePassingReview = requireLandingVerdict;
        changes.push('Renamed guard.requireLandingVerdict to guard.requirePassingReview');
      }
      if (hasPatternAlias) {
        next.filePatternChecks = patternChecks;
        changes.push('Moved guard.patternChecks to filePatternChecks');
      }
      if (Object.keys(nextGuard).length === 0) {
        delete next.guard;
      } else {
        next.guard = nextGuard;
      }
    }
  }

  if (isRecord(next.verify)) {
    const hasSurfacesAlias = Object.hasOwn(next.verify, 'surfaces');
    if (hasSurfacesAlias && Object.hasOwn(next.verify, 'targets')) {
      throw new Error('pack.verify cannot specify both pack.verify.targets and pack.verify.surfaces');
    }
    const listKey = hasSurfacesAlias ? 'surfaces' : Object.hasOwn(next.verify, 'targets') ? 'targets' : undefined;
    const rawList = listKey === undefined ? undefined : next.verify[listKey];
    let renamedLaunch = false;
    let renamedSmoke = false;
    const migratedList = Array.isArray(rawList)
      ? rawList.map((entry, index) => {
        if (!isRecord(entry)) return entry;
        const itemField = `pack.verify.${listKey}[${index}]`;
        if (Object.hasOwn(entry, 'startCommand') && Object.hasOwn(entry, 'launch')) {
          throw new Error(`${itemField} cannot specify both ${itemField}.startCommand and ${itemField}.launch`);
        }
        if (Object.hasOwn(entry, 'checkInstructions') && Object.hasOwn(entry, 'smoke')) {
          throw new Error(`${itemField} cannot specify both ${itemField}.checkInstructions and ${itemField}.smoke`);
        }
        const hasLaunch = Object.hasOwn(entry, 'launch');
        const hasSmoke = Object.hasOwn(entry, 'smoke');
        if (!hasLaunch && !hasSmoke) return entry;
        const { launch, smoke, ...restEntry } = entry;
        if (hasLaunch) renamedLaunch = true;
        if (hasSmoke) renamedSmoke = true;
        return {
          ...restEntry,
          ...(hasLaunch ? { startCommand: launch } : {}),
          ...(hasSmoke ? { checkInstructions: smoke } : {}),
        };
      })
      : rawList;

    if (hasSurfacesAlias || renamedLaunch || renamedSmoke) {
      const { surfaces: _surfaces, ...restVerify } = next.verify;
      next = {
        ...next,
        verify: {
          ...restVerify,
          targets: migratedList,
        },
      };
      if (hasSurfacesAlias) changes.push('Renamed verify.surfaces to verify.targets');
      if (renamedLaunch) changes.push('Renamed verify.targets[].launch to startCommand');
      if (renamedSmoke) changes.push('Renamed verify.targets[].smoke to checkInstructions');
    }
  }

  return next;
}

export function migratePackManifest(
  raw: unknown,
  options: MigratePackManifestOptions = {},
): PackMigrationResult {
  if (!isRecord(raw)) {
    throw new Error('Pack manifest must be an object.');
  }

  let current: Record<string, unknown> = { ...raw };
  const changes: string[] = [];

  if (!('version' in current) && 'schemaVersion' in current) {
    current = { ...current, version: current.schemaVersion };
    delete current.schemaVersion;
    changes.push('Renamed legacy schemaVersion to version');
  }

  const rawVersion = current.version;
  if (typeof rawVersion !== 'number' || !Number.isSafeInteger(rawVersion) || rawVersion < 1) {
    throw new Error(`Invalid pack manifest version: ${String(rawVersion)}`);
  }

  const fromVersion = rawVersion;
  if (fromVersion > CURRENT_PACK_SCHEMA_VERSION) {
    throw new Error(
      `Pack manifest version ${fromVersion} is newer than this svega supports (${CURRENT_PACK_SCHEMA_VERSION}). Upgrade @sendatz/vega.`,
    );
  }

  const steps = options.steps ?? PACK_MIGRATIONS;
  let version = fromVersion;
  while (version < CURRENT_PACK_SCHEMA_VERSION) {
    const step = steps.find((candidate) => candidate.fromVersion === version);
    if (step === undefined) {
      throw new Error(`No migration path from pack manifest version ${version} to ${CURRENT_PACK_SCHEMA_VERSION}.`);
    }
    current = { ...step.migrate(current) };
    changes.push(step.description);
    version = step.toVersion;
  }

  current = migratePrereleaseAliases(current, changes);

  const repoId = options.repoIdentity?.trim();
  if (current.scope === 'project' && !hasAnyMatchSelector(current.match) && repoId !== undefined && repoId !== '') {
    const existingMatch = isRecord(current.match) ? current.match : {};
    current = { ...current, match: { ...existingMatch, repos: [repoId] } };
    changes.push(`Added match.repos: [${JSON.stringify(repoId)}] for project pack`);
  }

  const manifest = validatePolicyPack(current);
  return {
    packId: manifest.id,
    fromVersion,
    toVersion: CURRENT_PACK_SCHEMA_VERSION,
    changed: changes.length > 0,
    changes,
    manifest,
  };
}

export interface PackUpgradeDiagnosisInput {
  readonly registration: PackRegistration;
  readonly isLocalExternal: boolean;
  readonly rawManifest?: unknown;
  readonly manifest?: PolicyPackManifest;
  readonly pinMismatchError?: string;
  readonly packReadError?: string;
  readonly currentVersion?: string;
  readonly repoIdentity?: string;
  readonly bootstrapProposal?: BootstrapProposal;
  readonly bootstrapWritten?: readonly string[];
  readonly bootstrapState?: BootstrapState;
}

export function diagnosePackUpgrade(input: PackUpgradeDiagnosisInput): readonly UpgradeFinding[] {
  const findings: UpgradeFinding[] = [];
  const {
    registration,
    isLocalExternal,
    rawManifest,
    manifest,
    pinMismatchError,
    packReadError,
    currentVersion,
    repoIdentity,
  } = input;
  const target = registration.id;

  if (pinMismatchError !== undefined) {
    findings.push({
      code: 'pack-pin-mismatch',
      severity: 'error',
      target,
      message: pinMismatchError,
      autoFixable: false,
      fixCommand: pinMismatchError.includes('missing a SHA-256 pin')
        ? 'svega pack sync'
        : 'svega pack sync --update-all-checksums',
    });
  }

  if (packReadError !== undefined && pinMismatchError === undefined) {
    findings.push({
      code: 'pack-unreadable',
      severity: 'error',
      target,
      message: packReadError,
      autoFixable: false,
      fixCommand: isLocalExternal ? `Inspect ${registration.source} and fix svega-pack.json` : 'svega pack sync',
    });
  }

  if (isRecord(rawManifest)) {
    const hasLegacySchemaVersion = !('version' in rawManifest) && 'schemaVersion' in rawManifest;
    const rawVersion = hasLegacySchemaVersion ? rawManifest.schemaVersion : rawManifest.version;
    const prereleaseAliases = detectPrereleaseAliases(rawManifest);
    if (typeof rawVersion === 'number' && Number.isSafeInteger(rawVersion) && rawVersion > CURRENT_PACK_SCHEMA_VERSION) {
      findings.push({
        code: 'pack-schema-future',
        severity: 'error',
        target,
        message: `Pack ${target} uses manifest version ${rawVersion} (this svega supports up to ${CURRENT_PACK_SCHEMA_VERSION}). Upgrade @sendatz/vega.`,
        autoFixable: false,
        fixCommand: 'npm install -g @sendatz/vega@latest',
      });
    } else if (
      hasLegacySchemaVersion
      || prereleaseAliases.length > 0
      || (typeof rawVersion === 'number' && Number.isSafeInteger(rawVersion) && rawVersion >= 1 && rawVersion < CURRENT_PACK_SCHEMA_VERSION)
    ) {
      const message = hasLegacySchemaVersion
        ? `Pack ${target} uses legacy schemaVersion field instead of version.`
        : prereleaseAliases.length > 0
          ? `Pack ${target} uses prerelease manifest fields (${prereleaseAliases.join(', ')}).`
          : `Pack ${target} uses schema version ${String(rawVersion)} (current is ${CURRENT_PACK_SCHEMA_VERSION}).`;
      findings.push({
        code: 'pack-schema-outdated',
        severity: 'warn',
        target,
        message,
        autoFixable: isLocalExternal,
        fixCommand: `svega pack migrate ${target} --apply`,
      });
    }
  }

  const minVersion = manifest?.minVegaVersion
    ?? (isRecord(rawManifest) && typeof rawManifest.minVegaVersion === 'string' ? rawManifest.minVegaVersion : undefined);
  if (
    minVersion !== undefined
    && currentVersion !== undefined
    && isValidSemver(minVersion)
    && isValidSemver(currentVersion)
    && compareSemver(currentVersion, minVersion) < 0
  ) {
    findings.push({
      code: 'pack-min-version-unsatisfied',
      severity: 'error',
      target,
      message: `Pack ${target} requires svega >= ${minVersion} (running ${currentVersion}). Upgrade @sendatz/vega.`,
      autoFixable: false,
      fixCommand: 'npm install -g @sendatz/vega@latest',
    });
  }

  const effectiveScope = registration.scope ?? manifest?.scope
    ?? (isRecord(rawManifest) && typeof rawManifest.scope === 'string' ? rawManifest.scope : undefined);
  const missingMatch = manifest !== undefined
    ? !hasPackMatch(manifest.match)
    : isRecord(rawManifest) && !hasAnyMatchSelector(rawManifest.match);
  if (effectiveScope === 'project' && missingMatch && pinMismatchError === undefined && packReadError === undefined) {
    const canAutoFixMatch = isLocalExternal && repoIdentity !== undefined;
    findings.push({
      code: 'pack-missing-match',
      severity: 'warn',
      target,
      message: `Project pack ${target} has no match.repos selector.`,
      autoFixable: canAutoFixMatch,
      fixCommand: repoIdentity !== undefined
        ? `svega pack migrate ${target} --apply --match-repo ${repoIdentity}`
        : `Specify the intended repository: svega pack migrate ${target} --apply --match-repo <org/name>`,
    });
  }

  if (pinMismatchError === undefined && packReadError === undefined) {
    const writtenIds = input.bootstrapWritten !== undefined
      ? input.bootstrapWritten
      : input.bootstrapProposal !== undefined
        ? input.bootstrapProposal.items
          .filter((item) => item.tier === 'auto' && item.disposition === 'new')
          .map((item) => item.id)
        : [];
    if (writtenIds.length > 0) {
      const versionNote = input.bootstrapState?.bootstrapVersion !== undefined
        && currentVersion !== undefined
        && input.bootstrapState.bootstrapVersion !== currentVersion
        ? ` (bootstrapped under v${input.bootstrapState.bootstrapVersion})`
        : '';
      const ids = writtenIds.join(', ');
      findings.push({
        code: 'pack-bootstrap-drift',
        severity: 'warn',
        target,
        message: `Pack ${target} is missing ${writtenIds.length} auto-detected ${writtenIds.length === 1 ? 'item' : 'items'} (${ids})${versionNote}.`,
        autoFixable: isLocalExternal,
        fixCommand: 'svega upgrade --apply',
      });
    }
  }

  return findings;
}
