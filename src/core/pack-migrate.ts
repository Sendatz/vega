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
  readonly currentVersion?: string;
  readonly repoIdentity?: string;
  readonly bootstrapProposal?: BootstrapProposal;
  readonly bootstrapState?: BootstrapState;
}

export function diagnosePackUpgrade(input: PackUpgradeDiagnosisInput): readonly UpgradeFinding[] {
  const findings: UpgradeFinding[] = [];
  const { registration, isLocalExternal, rawManifest, manifest, pinMismatchError, currentVersion, repoIdentity } = input;
  const target = registration.id;

  if (pinMismatchError !== undefined) {
    findings.push({
      code: 'pack-pin-mismatch',
      severity: 'error',
      target,
      message: pinMismatchError,
      autoFixable: false,
      fixCommand: 'svega pack sync --force',
    });
  }

  if (isRecord(rawManifest)) {
    const hasLegacySchemaVersion = !('version' in rawManifest) && 'schemaVersion' in rawManifest;
    const rawVersion = hasLegacySchemaVersion ? rawManifest.schemaVersion : rawManifest.version;
    if (typeof rawVersion === 'number' && Number.isSafeInteger(rawVersion) && rawVersion > CURRENT_PACK_SCHEMA_VERSION) {
      findings.push({
        code: 'pack-min-version-unsatisfied',
        severity: 'error',
        target,
        message: `Pack ${target} uses manifest version ${rawVersion} (this svega supports up to ${CURRENT_PACK_SCHEMA_VERSION}). Upgrade @sendatz/vega.`,
        autoFixable: false,
        fixCommand: 'npm install -g @sendatz/vega@latest',
      });
    } else if (
      hasLegacySchemaVersion
      || (typeof rawVersion === 'number' && Number.isSafeInteger(rawVersion) && rawVersion >= 1 && rawVersion < CURRENT_PACK_SCHEMA_VERSION)
    ) {
      findings.push({
        code: 'pack-schema-outdated',
        severity: 'warn',
        target,
        message: hasLegacySchemaVersion
          ? `Pack ${target} uses legacy schemaVersion field instead of version.`
          : `Pack ${target} uses schema version ${String(rawVersion)} (current is ${CURRENT_PACK_SCHEMA_VERSION}).`,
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
  if (effectiveScope === 'project' && missingMatch && pinMismatchError === undefined) {
    const repoArg = repoIdentity ?? '<org/name>';
    findings.push({
      code: 'pack-missing-match',
      severity: 'warn',
      target,
      message: `Project pack ${target} has no match.repos selector.`,
      autoFixable: isLocalExternal && repoIdentity !== undefined,
      fixCommand: `svega pack migrate ${target} --apply --match-repo ${repoArg}`,
    });
  }

  if (input.bootstrapProposal !== undefined && pinMismatchError === undefined) {
    const newAutoItems = input.bootstrapProposal.items.filter((item) => item.tier === 'auto' && item.disposition === 'new');
    if (newAutoItems.length > 0) {
      const versionNote = input.bootstrapState?.bootstrapVersion !== undefined
        && currentVersion !== undefined
        && input.bootstrapState.bootstrapVersion !== currentVersion
        ? ` (bootstrapped under v${input.bootstrapState.bootstrapVersion})`
        : '';
      const ids = newAutoItems.map((item) => item.id).join(', ');
      findings.push({
        code: 'pack-bootstrap-drift',
        severity: 'warn',
        target,
        message: `Pack ${target} is missing ${newAutoItems.length} auto-detected ${newAutoItems.length === 1 ? 'item' : 'items'} (${ids})${versionNote}.`,
        autoFixable: isLocalExternal,
        fixCommand: 'svega upgrade --apply',
      });
    }
  }

  return findings;
}
