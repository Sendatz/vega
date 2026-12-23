import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parsePackSource } from './core/pack-sources.js';
import { isTrustedSource } from './core/trust.js';
import { landedPackRegistration } from './cli-landed-pack.js';
import type { PackRegistration, TrustStatus, TrustStore } from './types.js';

interface FeatureSourcesInput {
  readonly root: string;
  readonly status: TrustStatus;
  readonly store: TrustStore;
  readonly overlayPacks: readonly string[];
  readonly registrations: readonly PackRegistration[];
}

type FeatureSource = {
  readonly registration: PackRegistration;
  readonly parsed: ReturnType<typeof parsePackSource>;
};

function inside(root: string, path: string): boolean {
  const pathFromRoot = relative(root, path);
  return pathFromRoot === '' || (pathFromRoot !== '..' && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot));
}

function parseSource(registration: PackRegistration, root: string): FeatureSource {
  try {
    const parsed = parsePackSource(registration.source, root);
    if (parsed.kind === 'in-repo' && !inside(resolve(root), parsed.path)) throw new Error();
    return { registration, parsed };
  } catch {
    throw new Error('Feature pack source is invalid or unsupported.');
  }
}

function approvedSources(source: FeatureSource, store: TrustStore): boolean {
  const sources = source.parsed.kind === 'file'
    ? [source.registration.source, source.parsed.path, pathToFileURL(source.parsed.path).href]
    : [source.registration.source];
  return sources.some((candidate) => isTrustedSource(candidate, store));
}

async function externalLandedRegistration(registration: PackRegistration, sourceRoot: string): Promise<PackRegistration> {
  const parsed = parsePackSource(registration.source, sourceRoot);
  if (parsed.kind !== 'file') return registration;
  let canonicalRoot: string;
  let canonicalPath: string;
  try {
    canonicalRoot = await realpath(sourceRoot);
    canonicalPath = await realpath(parsed.path);
  } catch {
    throw new Error('Unable to validate a trusted local feature pack source.');
  }
  if (inside(canonicalRoot, canonicalPath)) {
    return { ...registration, source: `./${relative(canonicalRoot, canonicalPath).replaceAll(sep, '/')}` };
  }
  const relativeFileSource = registration.source.startsWith('file:')
    && !registration.source.startsWith('file://')
    && !isAbsolute(registration.source);
  return relativeFileSource ? { ...registration, source: parsed.path } : registration;
}

function validateFeatureSources(input: FeatureSourcesInput): readonly FeatureSource[] {
  if (input.status === 'changed' || input.status === 'untrusted') {
    throw new Error('Repository configuration must be trusted before feature pack sources can be used.');
  }
  if (input.status === 'not-needed' && input.overlayPacks.length > 0) {
    throw new Error('Feature overlays require trusted repository configuration.');
  }

  const ids = new Set<string>();
  const sources = input.registrations.map((registration) => {
    if (!registration.id.trim() || ids.has(registration.id)) throw new Error('Duplicate feature pack registration IDs are not allowed.');
    ids.add(registration.id);
    if (typeof registration.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(registration.sha256)) {
      throw new Error('Feature pack registrations require a valid SHA-256 pin.');
    }
    return parseSource(registration, input.root);
  });

  if (input.overlayPacks.some((overlay) => !ids.has(overlay))) {
    throw new Error('Feature overlay references an unknown or unpinned pack.');
  }

  if (sources.some((source) => !approvedSources(source, input.store))) {
    throw new Error('Feature pack source is not approved by repository trust.');
  }

  if (input.overlayPacks.length > 0 && input.status !== 'trusted') {
    throw new Error('Feature overlays require trusted repository configuration.');
  }

  if (input.status === 'not-needed' && sources.some(({ parsed }) => parsed.kind === 'in-repo')) {
    throw new Error('In-repository feature packs require trusted repository configuration.');
  }

  return sources;
}

async function validateLocalSources(sources: readonly FeatureSource[], root: string, status: TrustStatus): Promise<void> {
  const local = sources.flatMap((source) => source.parsed.kind === 'file' || source.parsed.kind === 'in-repo'
    ? [{ source, path: source.parsed.path }]
    : []);
  if (local.length === 0) return;

  let canonicalRoot: string;
  let canonicalPaths: readonly string[];
  try {
    canonicalRoot = await realpath(root);
    canonicalPaths = await Promise.all(local.map(({ path }) => realpath(path)));
  } catch {
    throw new Error('Unable to validate a trusted local feature pack source.');
  }

  for (const [index, entry] of local.entries()) {
    const canonicalPath = canonicalPaths[index];
    if (canonicalPath === undefined) throw new Error('Unable to validate a trusted local feature pack source.');
    const inRepository = inside(canonicalRoot, canonicalPath);
    if (entry.source.parsed.kind === 'in-repo' && !inRepository) {
      throw new Error('In-repository feature pack source resolves outside the repository.');
    }
    if (inRepository && status !== 'trusted') {
      throw new Error('Feature packs inside the repository require trusted repository configuration.');
    }
  }
}

export async function assertFeatureSources(input: FeatureSourcesInput): Promise<void> {
  const sources = validateFeatureSources(input);
  await validateLocalSources(sources, input.root, input.status);
}

export async function prepareLandedSources(
  input: FeatureSourcesInput,
  sourceRoot: string,
): Promise<ReadonlyMap<string, PackRegistration>> {
  const originalSources = validateFeatureSources({ ...input, root: sourceRoot });
  let canonicalSourceRoot: string;
  try {
    canonicalSourceRoot = await realpath(sourceRoot);
  } catch {
    throw new Error('Unable to validate a trusted local feature pack source.');
  }
  const registrations = await Promise.all(originalSources.map(async ({ registration, parsed }) => {
    try {
      const resolved = parsed.kind === 'file' ? { ...registration, source: parsed.path } : registration;
      return await landedPackRegistration(resolved, canonicalSourceRoot, (original) => externalLandedRegistration(original, sourceRoot));
    } catch {
      throw new Error('Feature pack source is invalid or unsupported.');
    }
  }));
  const effectiveSources = registrations.map((registration) => parseSource(registration, input.root));
  await validateLocalSources(effectiveSources, input.root, input.status);
  return new Map(registrations.map((registration) => [registration.id, registration]));
}
