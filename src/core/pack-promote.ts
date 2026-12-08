import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep, win32 } from 'node:path';
import type { PackMatch, PolicyPackManifest, PromoteOptions, PromoteResult } from '../types.js';
import { compareSemver, hasPackMatch, validatePolicyPack } from './policy-pack.js';

export type { PromoteOptions, PromoteResult };

const HOME_DIR_PATTERN = /(?:^|[\s"'=])(?:\/Users\/[^/\s]+|\/home\/[^/\s]+|[A-Za-z]:[/\\]Users[/\\][^/\\\s]+)(?:[/\\]|$)/;
const VALID_PACK_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function assertNoHomePaths(value: unknown, fieldPath: string): void {
  if (typeof value === 'string') {
    if (HOME_DIR_PATTERN.test(value)) {
      throw new Error(`Promoted pack field ${fieldPath} contains a home-directory path and cannot be shared.`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      assertNoHomePaths(entry, `${fieldPath}[${index}]`);
    }
    return;
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      assertNoHomePaths(entry, fieldPath ? `${fieldPath}.${key}` : key);
    }
  }
}

function assertPackRelativeAsset(value: string, fieldPath: string, packDir?: string): void {
  if (isAbsolute(value) || win32.isAbsolute(value) || value.includes('${packDir}')) {
    throw new Error(`Promoted pack asset ${fieldPath} must be pack-relative: ${value}`);
  }
  const segments = value.replaceAll('\\', '/').split('/');
  if (segments.includes('..')) {
    throw new Error(`Promoted pack asset ${fieldPath} escapes the pack directory: ${value}`);
  }
  if (packDir !== undefined) {
    const rootReal = realpathSync(packDir);
    const candidate = resolve(rootReal, value);
    if (!isWithin(rootReal, candidate)) {
      throw new Error(`Promoted pack asset ${fieldPath} escapes the pack directory: ${value}`);
    }
    const exists = statSync(candidate, { throwIfNoEntry: false });
    if (exists === undefined) {
      throw new Error(`Promoted pack asset ${fieldPath} does not exist in pack directory: ${value}`);
    }
    const targetReal = realpathSync(candidate);
    if (!isWithin(rootReal, targetReal)) {
      throw new Error(`Promoted pack asset ${fieldPath} escapes the pack directory via symlink: ${value}`);
    }
  }
}

function deriveOrgFromRepos(repos: readonly string[] | undefined): string | undefined {
  if (repos === undefined) return undefined;
  for (const repo of repos) {
    const slash = repo.indexOf('/');
    if (slash > 0) {
      const org = repo.slice(0, slash).trim();
      if (org && !/[*?]/.test(org)) return org;
    }
  }
  return undefined;
}

function buildPromotedMatch(manifest: PolicyPackManifest, options: PromoteOptions): PackMatch {
  const existing = manifest.match ?? {};
  const { orgs: _prevOrgs, repos: prevRepos, ...rest } = existing;

  if (options.to === 'team') {
    if (options.matchOrgs.length > 0) {
      return { ...rest, orgs: [...new Set(options.matchOrgs)] };
    }
    const repos = [...new Set([...(prevRepos ?? []), ...options.matchRepos])];
    return {
      ...rest,
      ...(existing.orgs !== undefined && existing.orgs.length > 0 ? { orgs: existing.orgs } : {}),
      ...(repos.length > 0 ? { repos } : {}),
    };
  }

  const orgs = options.matchOrgs.length > 0
    ? [...new Set(options.matchOrgs)]
    : options.org !== undefined && options.org.trim() !== ''
      ? [options.org.trim()]
      : (() => {
        const derived = deriveOrgFromRepos(prevRepos);
        return derived === undefined ? (existing.orgs ? [...existing.orgs] : []) : [derived];
      })();

  return {
    ...rest,
    ...(orgs.length > 0 ? { orgs } : {}),
  };
}

const MIN_V02_VEGA_VERSION = '0.2.0';

function usesV02ManifestFeatures(manifest: PolicyPackManifest): boolean {
  return manifest.filePatternChecks !== undefined
    || manifest.guard?.requirePassingReview !== undefined
    || manifest.verify?.targets !== undefined
    || manifest.repositoryModelDirs !== undefined
    || manifest.requiredModelChecks !== undefined;
}

export function promotePolicyPack(manifest: PolicyPackManifest, options: PromoteOptions): PromoteResult {
  const validated = validatePolicyPack(manifest);
  const newId = options.id ?? `${validated.id}-${options.to}`;
  if (!VALID_PACK_ID.test(newId)) {
    throw new Error(`Invalid promoted pack ID: ${newId}`);
  }

  const match = buildPromotedMatch(validated, options);
  if (!hasPackMatch(match)) {
    throw new Error('Promoted pack needs a match selector. Pass --match-org or --match-repo.');
  }

  const dropped: string[] = [];
  const warnings: string[] = [];
  const { checks, tests, verify, ...baseFields } = validated;

  let promoted: PolicyPackManifest = {
    ...baseFields,
    id: newId,
    name: `${newId} ${options.to} policy`,
    scope: options.to,
    match,
  };

  if (options.to === 'team' || options.keepExecutables) {
    promoted = {
      ...promoted,
      ...(checks === undefined ? {} : { checks }),
      ...(tests === undefined ? {} : { tests }),
      ...(verify === undefined ? {} : { verify }),
    };
  } else {
    if (checks !== undefined && checks.length > 0) dropped.push('checks');
    if (tests !== undefined && Object.keys(tests).length > 0) dropped.push('tests');
    if (verify !== undefined) dropped.push('verify');
  }

  if (
    usesV02ManifestFeatures(promoted)
    && (promoted.minVegaVersion === undefined || compareSemver(promoted.minVegaVersion, MIN_V02_VEGA_VERSION) < 0)
  ) {
    promoted = { ...promoted, minVegaVersion: MIN_V02_VEGA_VERSION };
  }

  assertNoHomePaths(promoted, '');

  for (const [index, skill] of (promoted.skills ?? []).entries()) {
    assertPackRelativeAsset(skill.path, `skills[${index}].path`, options.packDir);
  }
  for (const [index, convention] of (promoted.conventions ?? []).entries()) {
    assertPackRelativeAsset(convention.path, `conventions[${index}].path`, options.packDir);
  }
  if (promoted.verify?.config !== undefined) {
    assertPackRelativeAsset(promoted.verify.config, 'verify.config', options.packDir);
  }
  if (promoted.formalDir !== undefined) {
    assertPackRelativeAsset(promoted.formalDir, 'formalDir', options.packDir);
  }

  return {
    manifest: validatePolicyPack(promoted),
    dropped,
    warnings,
  };
}
