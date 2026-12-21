import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  FormalModelCatalog,
  FormalModelCatalogEntry,
  FormalModelDiagnostic,
  FormalModelHint,
  FormalModelRoot,
  ModelOrigin,
  PackLayer,
} from '../types.js';

export const MAX_MODEL_SCAN_ENTRIES = 20_000;
export const MAX_MODEL_SCAN_DEPTH = 12;
export const MAX_MODEL_MANIFEST_BYTES = 1024 * 1024;
const MAX_HINT_FILE_BYTES = 256 * 1024;
const MAX_MODEL_HINTS = 3;

const IGNORED_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.cache',
  'coverage',
  'vendor',
]);

const HINT_IGNORED_DIRS = new Set([
  ...IGNORED_SCAN_DIRS,
  'docs',
  'doc',
  'locales',
  'locale',
  'i18n',
  'translations',
  '__snapshots__',
  'fixtures',
  '__fixtures__',
  'testdata',
  'mocks',
  '__mocks__',
  '__tests__',
  'tests',
  'test',
  'generated',
]);

const HINT_SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java', '.kt', '.rb',
  '.dart', '.swift', '.cs', '.php', '.sql', '.ex', '.exs',
]);

const DANGEROUS_QUINT_ARG_PATTERN = /^--no-invariant(?:=|$)/;
const ALLOWED_QUINT_ARG_PATTERN = /^--(?:main|init|step|backend|invariants?|inductive-invariant|temporal|observation|search-observations|max-steps|random-transitions|verbosity)(?:=|$)/;
const QUINT_IMPORT_PATTERN = /^\s*import\s+[^;\n]*?\bfrom\s+["']([^"']+)["']/gm;

export interface PathNormalizationResult {
  readonly ok: true;
  readonly path: string;
}

export interface PathNormalizationError {
  readonly ok: false;
  readonly reason: string;
}

export function normalizeRepoRelativePath(raw: string): PathNormalizationResult | PathNormalizationError {
  if (typeof raw !== 'string') return { ok: false, reason: 'Path must be a string.' };
  if (raw.includes('\0')) return { ok: false, reason: 'Path contains a NUL byte.' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: 'Path must not be empty.' };
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return { ok: false, reason: 'UNC paths are not allowed.' };
  }
  if (/^[A-Za-z]:[/\\]/.test(trimmed)) {
    return { ok: false, reason: 'Drive-letter paths are not allowed.' };
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    return { ok: false, reason: 'Absolute paths are not allowed.' };
  }
  if (/[*?[\]]/.test(trimmed)) {
    return { ok: false, reason: 'Wildcard syntax is not allowed in model coverage or directory paths.' };
  }
  let normalized = trimmed.replaceAll('\\', '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (!normalized || normalized === '.') {
    return { ok: false, reason: 'Root-only path is not allowed.' };
  }
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.') {
      return { ok: false, reason: 'Path contains an empty or redundant segment.' };
    }
    if (segment === '..') {
      return { ok: false, reason: 'Parent directory traversal (..) is not allowed.' };
    }
  }
  return { ok: true, path: segments.join('/') };
}

export function isReadOnlyVerificationArg(argument: string): boolean {
  if (argument.includes('\0') || argument.trim() === '') return false;
  if (DANGEROUS_QUINT_ARG_PATTERN.test(argument)) return false;
  return !argument.startsWith('-') || ALLOWED_QUINT_ARG_PATTERN.test(argument);
}

export function isDangerousVerificationArg(argument: string): boolean {
  return DANGEROUS_QUINT_ARG_PATTERN.test(argument);
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function toPosixRelative(from: string, to: string): string {
  return relative(from, to).split(sep).join('/');
}

function tryRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyOptionValue(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.startsWith('-') && !value.includes('\0');
}

export function inspectFormalDirectoryAssets(
  packRoot: string,
  formalDirRel: string,
): void {
  const packReal = realpathSync(packRoot);
  const candidate = resolve(packReal, formalDirRel);
  if (!isInsideDir(packReal, candidate)) {
    throw new Error('formalDir must stay inside the policy pack directory.');
  }
  let dirLstat;
  try {
    dirLstat = lstatSync(candidate);
  } catch {
    throw new Error('formalDir does not exist inside the policy pack.');
  }
  if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
    throw new Error('formalDir must be a contained directory (symlinks are not allowed).');
  }
  const formalReal = realpathSync(candidate);
  if (!isInsideDir(packReal, formalReal)) {
    throw new Error('formalDir resolves outside the policy pack directory.');
  }

  const qntFiles: string[] = [];
  const manifestFiles: string[] = [];
  const visited = new Set<string>();

  function walk(currentDir: string, depth: number): void {
    if (depth > MAX_MODEL_SCAN_DEPTH) {
      throw new Error(`formalDir exceeds maximum nesting depth (${MAX_MODEL_SCAN_DEPTH}).`);
    }
    const currentReal = realpathSync(currentDir);
    if (!isInsideDir(formalReal, currentReal)) {
      throw new Error(`formalDir entry escapes pack boundary: ${currentDir}`);
    }
    if (visited.has(currentReal)) return;
    visited.add(currentReal);

    const entries = readdirSync(currentDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(currentDir, entry.name);
      const entryStat = lstatSync(full);
      if (entryStat.isSymbolicLink()) {
        throw new Error(`Symlink is not allowed inside formalDir: ${toPosixRelative(packReal, full)}`);
      }
      if (entryStat.isDirectory()) {
        walk(full, depth + 1);
      } else if (entryStat.isFile()) {
        if (entry.name.endsWith('.qnt')) qntFiles.push(full);
        else if (entry.name === 'manifest.json') manifestFiles.push(full);
      } else {
        throw new Error(`Unsupported special file inside formalDir: ${toPosixRelative(packReal, full)}`);
      }
    }
  }

  walk(formalReal, 0);

  for (const manifestPath of manifestFiles) {
    const info = statSync(manifestPath);
    if (info.size > MAX_MODEL_MANIFEST_BYTES) {
      throw new Error(`Formal manifest exceeds ${MAX_MODEL_MANIFEST_BYTES} bytes: ${toPosixRelative(packReal, manifestPath)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      throw new Error(
        `Malformed JSON in ${toPosixRelative(packReal, manifestPath)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const list = isRecord(parsed) && 'specs' in parsed ? parsed.specs : parsed;
    if (!Array.isArray(list)) {
      throw new Error(`Expected a specs array in ${toPosixRelative(packReal, manifestPath)}.`);
    }
    const manifestDir = dirname(manifestPath);
    for (const item of list) {
      if (!isRecord(item) || typeof item.file !== 'string' || !item.file.trim()) continue;
      if (isAbsolute(item.file)) {
        throw new Error(`Manifest spec file must be relative: ${item.file}`);
      }
      const target = resolve(manifestDir, item.file);
      if (!isInsideDir(formalReal, target)) {
        throw new Error(`Manifest spec file escapes formalDir: ${item.file}`);
      }
      let targetStat;
      try {
        targetStat = lstatSync(target);
      } catch {
        throw new Error(`Manifest spec file not found: ${item.file}`);
      }
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        throw new Error(`Manifest spec file must be a contained regular file: ${item.file}`);
      }
    }
  }

  for (const qntPath of qntFiles) {
    const source = readFileSync(qntPath, 'utf8');
    const qntDir = dirname(qntPath);
    QUINT_IMPORT_PATTERN.lastIndex = 0;
    for (const match of source.matchAll(QUINT_IMPORT_PATTERN)) {
      const importRef = match[1];
      if (!importRef) continue;
      if (isAbsolute(importRef) || /^[A-Za-z]:[/\\]/.test(importRef)) {
        throw new Error(`Quint import in ${toPosixRelative(packReal, qntPath)} must be relative: ${importRef}`);
      }
      const candidatePath = importRef.endsWith('.qnt') ? importRef : `${importRef}.qnt`;
      const resolvedImport = resolve(qntDir, candidatePath);
      if (!isInsideDir(formalReal, resolvedImport)) {
        throw new Error(`Quint import in ${toPosixRelative(packReal, qntPath)} escapes formalDir: ${importRef}`);
      }
      let importStat;
      try {
        importStat = lstatSync(resolvedImport);
      } catch {
        continue;
      }
      if (importStat.isSymbolicLink() || !importStat.isFile()) {
        throw new Error(`Quint import in ${toPosixRelative(packReal, qntPath)} must be a regular file: ${importRef}`);
      }
    }
  }
}

interface ScanAccumulator {
  entriesVisited: number;
  truncated: boolean;
  truncatedAt?: string;
}

function scanDirectoryTree(
  dir: string,
  baseForLabels: string,
  acc: ScanAccumulator,
  maxEntries: number,
  maxDepth: number,
  visitedRealDirs: Set<string>,
): { readonly models: string[]; readonly manifests: string[] } {
  const models: string[] = [];
  const manifests: string[] = [];

  function visit(current: string, depth: number): void {
    if (acc.truncated) return;
    if (depth > maxDepth) return;
    const real = tryRealpath(current);
    if (real === undefined || visitedRealDirs.has(real)) return;
    visitedRealDirs.add(real);

    let dirents;
    try {
      dirents = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of dirents) {
      if (acc.entriesVisited >= maxEntries) {
        acc.truncated = true;
        acc.truncatedAt = toPosixRelative(baseForLabels, join(current, entry.name)) || entry.name;
        return;
      }
      acc.entriesVisited += 1;
      const full = join(current, entry.name);
      let entryStat;
      try {
        entryStat = lstatSync(full);
      } catch {
        continue;
      }
      if (entryStat.isSymbolicLink()) continue;
      if (entryStat.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(entry.name)) continue;
        visit(full, depth + 1);
      } else if (entryStat.isFile()) {
        if (entry.name.endsWith('.qnt')) models.push(full);
        else if (entry.name === 'manifest.json') manifests.push(full);
      }
    }
  }

  visit(dir, 0);
  models.sort();
  manifests.sort();
  return { models, manifests };
}

function buildIncompleteReasons(entry: {
  readonly manifestPath?: string;
  readonly invariant?: string;
  readonly args: readonly string[];
  readonly coveredFiles: readonly string[];
  readonly syncedCommitSha?: string;
  readonly mutantFile?: string;
  readonly witnessTest?: string;
}): readonly string[] {
  const reasons: string[] = [];
  if (entry.manifestPath === undefined) {
    reasons.push('loose model (no manifest)');
  }
  const hasArgInvariant = entry.args.some((arg) => /^--invariants?(?:=|$)/.test(arg));
  if (entry.invariant === undefined && !hasArgInvariant) {
    reasons.push('missing invariant');
  }
  if (entry.coveredFiles.length === 0) {
    reasons.push('missing coveredFiles');
  }
  if (entry.syncedCommitSha === undefined) {
    reasons.push('missing syncedCommitSha');
  }
  if (entry.mutantFile === undefined) {
    reasons.push('missing broken mutant');
  }
  if (entry.witnessTest === undefined) {
    reasons.push('missing witnessTest');
  }
  return reasons;
}

export function parseFormalManifestFile(
  manifestPath: string,
  origin: ModelOrigin,
  knownModels: ReadonlySet<string>,
  maxManifestBytes = MAX_MODEL_MANIFEST_BYTES,
): {
  readonly entries: readonly FormalModelCatalogEntry[];
  readonly diagnostics: readonly FormalModelDiagnostic[];
} {
  const diagnostics: FormalModelDiagnostic[] = [];
  let rawBytes: Buffer;
  try {
    const info = statSync(manifestPath);
    if (info.size > maxManifestBytes) {
      diagnostics.push({
        severity: 'error',
        path: manifestPath,
        message: `Manifest exceeds ${maxManifestBytes} byte limit (${info.size} bytes).`,
      });
      return { entries: [], diagnostics };
    }
    rawBytes = readFileSync(manifestPath);
  } catch (error) {
    diagnostics.push({
      severity: 'error',
      path: manifestPath,
      message: `Could not read manifest: ${error instanceof Error ? error.message : String(error)}`,
    });
    return { entries: [], diagnostics };
  }

  let data: unknown;
  try {
    data = JSON.parse(rawBytes.toString('utf8'));
  } catch (error) {
    diagnostics.push({
      severity: 'error',
      path: manifestPath,
      message: `Malformed manifest JSON: ${error instanceof Error ? error.message : String(error)}`,
    });
    return { entries: [], diagnostics };
  }

  const rawSpecs = isRecord(data) && 'specs' in data ? data.specs : data;
  if (!Array.isArray(rawSpecs)) {
    diagnostics.push({
      severity: 'error',
      path: manifestPath,
      message: 'Expected a specs array or { "specs": [...] } object.',
    });
    return { entries: [], diagnostics };
  }

  const manifestDir = dirname(manifestPath);
  const entries: FormalModelCatalogEntry[] = [];

  for (const [index, rawEntry] of rawSpecs.entries()) {
    const entryDiagnostics: FormalModelDiagnostic[] = [];
    if (!isRecord(rawEntry) || typeof rawEntry.id !== 'string' || !rawEntry.id.trim() || typeof rawEntry.file !== 'string' || !rawEntry.file.trim()) {
      diagnostics.push({
        severity: 'error',
        path: manifestPath,
        message: `Spec entry [${index}] requires non-empty string "id" and "file".`,
      });
      continue;
    }

    const id = rawEntry.id.trim();
    const resolvedFile = resolve(manifestDir, rawEntry.file);
    const relToManifest = relative(manifestDir, resolvedFile);
    if (isAbsolute(relToManifest) || relToManifest === '..' || relToManifest.startsWith('..' + sep) || resolvedFile.endsWith('.broken.qnt') || !knownModels.has(resolvedFile)) {
      diagnostics.push({
        severity: 'error',
        path: manifestPath,
        message: `Spec "${id}" references invalid or missing model file "${rawEntry.file}".`,
      });
      continue;
    }

    const extractOption = (field: 'main' | 'init' | 'step' | 'invariant' | 'witnessTest'): string | undefined => {
      if (!(field in rawEntry) || rawEntry[field] === undefined) return undefined;
      const value = rawEntry[field];
      if (!isNonEmptyOptionValue(value)) {
        entryDiagnostics.push({
          severity: 'error',
          path: manifestPath,
          message: `Invalid value for "${field}" in spec "${id}".`,
        });
        return undefined;
      }
      return value;
    };

    const main = extractOption('main');
    const init = extractOption('init');
    const step = extractOption('step');
    const invariant = extractOption('invariant');
    const witnessTest = extractOption('witnessTest');

    let bounds: string | undefined;
    if ('bounds' in rawEntry && rawEntry.bounds !== undefined) {
      if (typeof rawEntry.bounds !== 'string' || !/^\d+$/.test(rawEntry.bounds) || !Number.isSafeInteger(Number(rawEntry.bounds))) {
        entryDiagnostics.push({
          severity: 'error',
          path: manifestPath,
          message: `Invalid bounds in spec "${id}": expected a positive integer string.`,
        });
      } else {
        bounds = rawEntry.bounds;
      }
    }

    const args: string[] = [];
    if ('args' in rawEntry && rawEntry.args !== undefined) {
      if (!Array.isArray(rawEntry.args) || !rawEntry.args.every((item): item is string => typeof item === 'string' && item.trim() !== '' && !item.includes('\0'))) {
        entryDiagnostics.push({
          severity: 'error',
          path: manifestPath,
          message: `Invalid args in spec "${id}": expected an array of non-empty strings.`,
        });
      } else {
        for (const arg of rawEntry.args) {
          if (isDangerousVerificationArg(arg)) {
            entryDiagnostics.push({
              severity: 'error',
              path: manifestPath,
              message: `Disallowed verification override "${arg}" in spec "${id}".`,
            });
          } else if (!isReadOnlyVerificationArg(arg)) {
            entryDiagnostics.push({
              severity: 'error',
              path: manifestPath,
              message: `Expected read-only Quint verification arguments in spec "${id}" (got "${arg}").`,
            });
          }
          args.push(arg);
        }
      }
    }

    const coveredFiles: string[] = [];
    if ('coveredFiles' in rawEntry && rawEntry.coveredFiles !== undefined) {
      if (!Array.isArray(rawEntry.coveredFiles)) {
        entryDiagnostics.push({
          severity: 'error',
          path: manifestPath,
          message: `Invalid coveredFiles in spec "${id}": expected an array of repository-relative paths.`,
        });
      } else {
        const seen = new Set<string>();
        for (const rawPath of rawEntry.coveredFiles) {
          if (typeof rawPath !== 'string') {
            entryDiagnostics.push({
              severity: 'error',
              path: manifestPath,
              message: `Invalid coveredFiles entry in spec "${id}": expected a string.`,
            });
            continue;
          }
          const normalized = normalizeRepoRelativePath(rawPath);
          if (!normalized.ok) {
            entryDiagnostics.push({
              severity: 'error',
              path: manifestPath,
              message: `Invalid coveredFiles path "${rawPath}" in spec "${id}": ${normalized.reason}`,
            });
            continue;
          }
          if (!seen.has(normalized.path)) {
            seen.add(normalized.path);
            coveredFiles.push(normalized.path);
          }
        }
      }
    }

    let syncedCommitSha: string | undefined;
    if ('syncedCommitSha' in rawEntry && rawEntry.syncedCommitSha !== undefined) {
      if (typeof rawEntry.syncedCommitSha !== 'string' || !rawEntry.syncedCommitSha.trim() || rawEntry.syncedCommitSha.includes('\0')) {
        entryDiagnostics.push({
          severity: 'error',
          path: manifestPath,
          message: `Invalid syncedCommitSha in spec "${id}".`,
        });
      } else {
        syncedCommitSha = rawEntry.syncedCommitSha.trim();
      }
    }

    const mutantCandidate = resolvedFile.slice(0, -'.qnt'.length) + '.broken.qnt';
    const mutantFile = knownModels.has(mutantCandidate) ? mutantCandidate : undefined;
    const incompleteReasons = buildIncompleteReasons({
      manifestPath,
      ...(invariant === undefined ? {} : { invariant }),
      args,
      coveredFiles,
      ...(syncedCommitSha === undefined ? {} : { syncedCommitSha }),
      ...(mutantFile === undefined ? {} : { mutantFile }),
      ...(witnessTest === undefined ? {} : { witnessTest }),
    });

    entries.push({
      id,
      origin,
      manifestPath,
      file: resolvedFile,
      relativeFile: toPosixRelative(origin.root, resolvedFile),
      ...(main === undefined ? {} : { main }),
      ...(init === undefined ? {} : { init }),
      ...(step === undefined ? {} : { step }),
      ...(invariant === undefined ? {} : { invariant }),
      ...(witnessTest === undefined ? {} : { witnessTest }),
      ...(bounds === undefined ? {} : { bounds }),
      args,
      coveredFiles,
      ...(syncedCommitSha === undefined ? {} : { syncedCommitSha }),
      ...(mutantFile === undefined ? {} : { mutantFile }),
      incompleteReasons,
      diagnostics: entryDiagnostics,
    });
  }

  return { entries, diagnostics };
}

export interface DiscoverModelCatalogOptions {
  readonly worktreeRoot: string;
  readonly worktreeRootIsReal?: boolean | undefined;
  readonly rootEntryNames?: ReadonlySet<string> | undefined;
  readonly rootDirents?: readonly Dirent[] | undefined;
  readonly explicitDirs?: readonly string[];
  readonly repositoryModelDirs?: readonly string[];
  readonly packFormalDirs?: readonly {
    readonly dir: string;
    readonly packId?: string;
    readonly packScope?: PackLayer;
  }[];
  readonly includeBroadRepoScan?: boolean;
  readonly maxEntries?: number;
  readonly maxDepth?: number;
  readonly maxManifestBytes?: number;
}

function compareEntries(a: FormalModelCatalogEntry, b: FormalModelCatalogEntry): number {
  if (a.origin.source !== b.origin.source) return a.origin.source < b.origin.source ? -1 : 1;
  if (a.origin.root !== b.origin.root) return a.origin.root < b.origin.root ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return a.relativeFile < b.relativeFile ? -1 : a.relativeFile > b.relativeFile ? 1 : 0;
}

export function discoverModelCatalog(options: DiscoverModelCatalogOptions): FormalModelCatalog {
  const worktreeReal = options.worktreeRootIsReal
    ? options.worktreeRoot
    : (tryRealpath(resolve(options.worktreeRoot)) ?? resolve(options.worktreeRoot));
  const maxEntries = options.maxEntries ?? MAX_MODEL_SCAN_ENTRIES;
  const maxDepth = options.maxDepth ?? MAX_MODEL_SCAN_DEPTH;
  const maxManifestBytes = options.maxManifestBytes ?? MAX_MODEL_MANIFEST_BYTES;

  const diagnostics: FormalModelDiagnostic[] = [];
  const roots: FormalModelRoot[] = [];
  const entries: FormalModelCatalogEntry[] = [];
  const seenCanonicalRoots = new Set<string>();
  const visitedRealDirs = new Set<string>();
  const acc: ScanAccumulator = { entriesVisited: 0, truncated: false };

  function scanRoot(
    dirPath: string,
    source: 'repository' | 'pack',
    explicit: boolean,
    meta?: { readonly packId?: string; readonly packScope?: PackLayer; readonly relativeRoot?: string },
  ): void {
    const resolvedDir = resolve(dirPath);
    let linkStat;
    try {
      linkStat = lstatSync(resolvedDir);
    } catch {
      if (explicit) {
        diagnostics.push({
          severity: 'error',
          path: resolvedDir,
          message: `Configured model directory does not exist: ${meta?.relativeRoot ?? resolvedDir}`,
        });
        const origin: ModelOrigin = {
          source,
          root: resolvedDir,
          ...(meta?.packId === undefined ? {} : { packId: meta.packId }),
          ...(meta?.packScope === undefined ? {} : { packScope: meta.packScope }),
        };
        roots.push({
          origin,
          ...(meta?.relativeRoot === undefined ? {} : { relativeRoot: meta.relativeRoot }),
          explicit,
          exists: false,
        });
      }
      return;
    }

    if (source === 'repository' && linkStat.isSymbolicLink()) {
      diagnostics.push({
        severity: 'error',
        path: resolvedDir,
        message: `Repository model directory must not be a symlink: ${meta?.relativeRoot ?? resolvedDir}`,
      });
      return;
    }

    let dirStat;
    try {
      dirStat = statSync(resolvedDir);
    } catch {
      if (explicit) {
        diagnostics.push({
          severity: 'error',
          path: resolvedDir,
          message: `Configured model directory does not exist: ${meta?.relativeRoot ?? resolvedDir}`,
        });
      }
      return;
    }

    if (!dirStat.isDirectory()) {
      if (explicit) {
        diagnostics.push({
          severity: 'error',
          path: resolvedDir,
          message: `Configured model path is not a directory: ${meta?.relativeRoot ?? resolvedDir}`,
        });
      }
      return;
    }

    const canonical = tryRealpath(resolvedDir) ?? resolvedDir;
    if (source === 'repository' && !isInsideDir(worktreeReal, canonical)) {
      diagnostics.push({
        severity: 'error',
        path: resolvedDir,
        message: `Repository model directory escapes repository root: ${meta?.relativeRoot ?? resolvedDir}`,
      });
      return;
    }
    if (seenCanonicalRoots.has(canonical)) return;
    seenCanonicalRoots.add(canonical);

    const relRoot = meta?.relativeRoot ?? (isInsideDir(worktreeReal, canonical) ? toPosixRelative(worktreeReal, canonical) : undefined);
    const origin: ModelOrigin = {
      source,
      root: canonical,
      ...(meta?.packId === undefined ? {} : { packId: meta.packId }),
      ...(meta?.packScope === undefined ? {} : { packScope: meta.packScope }),
    };

    roots.push({
      origin,
      ...(relRoot === undefined || relRoot === '' ? {} : { relativeRoot: relRoot }),
      explicit,
      exists: true,
    });

    const { models, manifests } = scanDirectoryTree(canonical, worktreeReal, acc, maxEntries, maxDepth, visitedRealDirs);
    const modelSet = new Set(models);
    const configuredFiles = new Set<string>();

    for (const manifestPath of manifests) {
      const parsed = parseFormalManifestFile(manifestPath, origin, modelSet, maxManifestBytes);
      diagnostics.push(...parsed.diagnostics);
      for (const entry of parsed.entries) {
        configuredFiles.add(entry.file);
        entries.push(entry);
      }
    }

    for (const modelFile of models) {
      if (modelFile.endsWith('.broken.qnt') || configuredFiles.has(modelFile)) continue;
      const mutantCandidate = modelFile.slice(0, -'.qnt'.length) + '.broken.qnt';
      const mutantFile = modelSet.has(mutantCandidate) ? mutantCandidate : undefined;
      const incompleteReasons = buildIncompleteReasons({
        args: [],
        coveredFiles: [],
        ...(mutantFile === undefined ? {} : { mutantFile }),
      });
      entries.push({
        id: basename(modelFile, '.qnt'),
        origin,
        file: modelFile,
        relativeFile: toPosixRelative(canonical, modelFile),
        args: [],
        coveredFiles: [],
        ...(mutantFile === undefined ? {} : { mutantFile }),
        incompleteReasons,
        diagnostics: [],
      });
    }
  }

  if (options.explicitDirs !== undefined && options.explicitDirs.length > 0) {
    for (const dir of options.explicitDirs) {
      const resolvedDir = resolve(worktreeReal, dir);
      const source: 'repository' | 'pack' = isInsideDir(worktreeReal, resolvedDir) ? 'repository' : 'pack';
      scanRoot(resolvedDir, source, true);
    }
  } else {
    if (options.rootEntryNames === undefined || options.rootEntryNames.has('formal')) {
      scanRoot(join(worktreeReal, 'formal'), 'repository', false, { relativeRoot: 'formal' });
    }

    for (const repoDir of options.repositoryModelDirs ?? []) {
      const normalized = normalizeRepoRelativePath(repoDir);
      if (!normalized.ok) {
        diagnostics.push({
          severity: 'error',
          path: repoDir,
          message: `Invalid repositoryModelDirs entry "${repoDir}": ${normalized.reason}`,
        });
        continue;
      }
      const target = resolve(worktreeReal, normalized.path);
      if (!isInsideDir(worktreeReal, target)) {
        diagnostics.push({
          severity: 'error',
          path: repoDir,
          message: `repositoryModelDirs entry escapes repository root: "${repoDir}".`,
        });
        continue;
      }
      scanRoot(target, 'repository', true, { relativeRoot: normalized.path });
    }

    for (const packDir of options.packFormalDirs ?? []) {
      scanRoot(packDir.dir, 'pack', true, {
        ...(packDir.packId === undefined ? {} : { packId: packDir.packId }),
        ...(packDir.packScope === undefined ? {} : { packScope: packDir.packScope }),
      });
    }

    if (options.includeBroadRepoScan) {
      const broadVisited = new Set<string>(visitedRealDirs);
      const broadQntFiles: string[] = [];
      const broadManifestDirs = new Set<string>();

      function broadWalk(current: string, depth: number): void {
        if (acc.truncated || depth > maxDepth) return;
        const real = depth === 0 ? worktreeReal : tryRealpath(current);
        if (real === undefined || broadVisited.has(real)) return;
        broadVisited.add(real);

        let dirents: Dirent[];
        if (depth === 0 && options.rootDirents !== undefined) {
          dirents = [...options.rootDirents];
        } else {
          try {
            dirents = readdirSync(current, { withFileTypes: true });
          } catch {
            return;
          }
        }
        dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

        let hasQntHere = false;
        let hasManifestHere = false;
        const subdirs: string[] = [];

        for (const entry of dirents) {
          if (acc.entriesVisited >= maxEntries) {
            acc.truncated = true;
            acc.truncatedAt = toPosixRelative(worktreeReal, join(current, entry.name)) || entry.name;
            return;
          }
          acc.entriesVisited += 1;
          const full = join(current, entry.name);
          let entryStat;
          try {
            entryStat = lstatSync(full);
          } catch {
            continue;
          }
          if (entryStat.isSymbolicLink()) continue;
          if (entryStat.isDirectory()) {
            if (IGNORED_SCAN_DIRS.has(entry.name)) continue;
            subdirs.push(full);
          } else if (entryStat.isFile()) {
            if (entry.name.endsWith('.qnt')) {
              hasQntHere = true;
              broadQntFiles.push(full);
            } else if (entry.name === 'manifest.json') {
              hasManifestHere = true;
            }
          }
        }

        if (hasQntHere && hasManifestHere) {
          broadManifestDirs.add(real);
        }
        for (const sub of subdirs) {
          broadWalk(sub, depth + 1);
        }
      }

      broadWalk(worktreeReal, 0);

      const discoveredRoots = new Set<string>();
      for (const qntFile of broadQntFiles) {
        let dir = dirname(qntFile);
        let chosen = dir;
        while (isInsideDir(worktreeReal, dir) && dir !== worktreeReal) {
          const realDir = tryRealpath(dir);
          if (realDir !== undefined && broadManifestDirs.has(realDir)) {
            chosen = realDir;
            break;
          }
          const parent = dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
        if (chosen !== worktreeReal) {
          discoveredRoots.add(chosen);
        }
      }

      for (const discoveredRoot of [...discoveredRoots].sort()) {
        const rel = toPosixRelative(worktreeReal, discoveredRoot);
        if (!rel) continue;
        scanRoot(discoveredRoot, 'repository', false, { relativeRoot: rel });
      }
    }
  }

  roots.sort((a, b) => {
    if (a.origin.source !== b.origin.source) return a.origin.source < b.origin.source ? -1 : 1;
    const labelA = a.relativeRoot ?? a.origin.root;
    const labelB = b.relativeRoot ?? b.origin.root;
    return labelA < labelB ? -1 : labelA > labelB ? 1 : 0;
  });
  entries.sort(compareEntries);

  return {
    roots,
    entries,
    diagnostics,
    truncated: acc.truncated,
    ...(acc.truncatedAt === undefined ? {} : { truncatedAt: acc.truncatedAt }),
  };
}

function normalizeChangedPathForMatch(raw: string): string | undefined {
  const normalized = normalizeRepoRelativePath(raw);
  return normalized.ok ? normalized.path : undefined;
}

export function matchCoveredPaths(
  entry: FormalModelCatalogEntry,
  changedPaths: readonly string[],
  worktreeRoot?: string,
): readonly string[] {
  const matched = new Set<string>();
  const worktreeReal = worktreeRoot === undefined ? undefined : (tryRealpath(resolve(worktreeRoot)) ?? resolve(worktreeRoot));

  const selfPaths = new Set<string>();
  if (entry.origin.source === 'repository' && worktreeReal !== undefined) {
    for (const candidate of [entry.file, entry.mutantFile, entry.manifestPath]) {
      if (candidate === undefined) continue;
      const realCandidate = tryRealpath(candidate) ?? candidate;
      if (isInsideDir(worktreeReal, realCandidate)) {
        selfPaths.add(toPosixRelative(worktreeReal, realCandidate));
      }
    }
  }

  for (const rawChanged of changedPaths) {
    const changed = normalizeChangedPathForMatch(rawChanged);
    if (changed === undefined) continue;
    if (selfPaths.has(changed)) {
      matched.add(changed);
      continue;
    }
    for (const covered of entry.coveredFiles) {
      if (changed === covered || changed.startsWith(covered + '/')) {
        matched.add(changed);
        break;
      }
    }
  }

  return [...matched].sort();
}

interface HintRule {
  readonly id: string;
  readonly signalALabel: string;
  readonly signalA: RegExp;
  readonly signalBLabel: string;
  readonly signalB: RegExp;
  readonly question: string;
}

const MODEL_HINT_RULES: readonly HintRule[] = [
  {
    id: 'retry-idempotency',
    signalALabel: 'retry or redelivery handling',
    signalA: /\b(?:retry|retries|requeue|redeliver|backoff|maxAttempts|attemptCount)\b/i,
    signalBLabel: 'idempotency or deduplication guard',
    signalB: /\b(?:idempotency|idempotent|dedup|dedupe|deduplicate|alreadyProcessed|idempotencyKey|dedupKey)\b/i,
    question: 'Can a retry and acknowledgement or duplicate delivery apply the same effect twice?',
  },
  {
    id: 'concurrent-lease-claim',
    signalALabel: 'lock, lease, or job claim coordination',
    signalA: /\b(?:acquireLock|releaseLock|fencingToken|claimJob|claimTask|compareAndSwap|FOR\s+UPDATE|optimisticLock|leaseId|leaseExpires)\b/i,
    signalBLabel: 'concurrent release, cancellation, or expiration transition',
    signalB: /\b(?:releaseLock|reclaim|cancelJob|cancelTask|heartbeat|renewLease|leaseExpired|takeover)\b/i,
    question: 'Can two workers claim, cancel, or release the same item concurrently and violate exclusive ownership?',
  },
  {
    id: 'backfill-cutover-resume',
    signalALabel: 'backfill, cutover, or dual-write transition',
    signalA: /\b(?:backfill|cutover|dualWrite|dual_write|shadowWrite|drainQueue)\b/i,
    signalBLabel: 'resume cursor, checkpoint, or watermark state',
    signalB: /\b(?:checkpoint|resumeFrom|lastProcessedId|watermark|resumeCursor|cursorToken)\b/i,
    question: 'If this backfill or cutover restarts while writers are active, can records be skipped or double-applied?',
  },
  {
    id: 'revocation-cache-boundary',
    signalALabel: 'token, session, or permission revocation',
    signalA: /\b(?:revokeToken|revokeSession|revokePermission|invalidateSession|revocationList|tokenRevoked)\b/i,
    signalBLabel: 'cached permission or session decision',
    signalB: /\b(?:permissionCache|sessionCache|authCache|cachedDecision|cachedRole|cacheTtl)\b/i,
    question: 'If a token or permission is revoked while a cached decision is live, what is the allowed boundary for in-flight requests?',
  },
];

function isIgnoredHintFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const base = basename(lower);
  if (
    base.includes('.test.')
    || base.includes('.spec.')
    || base.endsWith('.snap')
    || base.endsWith('.d.ts')
    || base.includes('.generated.')
    || base.includes('.gen.')
    || base.endsWith('.min.js')
    || base.endsWith('.min.css')
    || base.includes('.fixture.')
    || base.includes('.mock.')
  ) {
    return true;
  }
  const ext = extname(lower);
  if (!HINT_SOURCE_EXTENSIONS.has(ext)) return true;
  const segments = lower.split('/');
  return segments.some((segment) => HINT_IGNORED_DIRS.has(segment));
}

export function scanModelHints(
  worktreeRoot: string,
  catalog?: FormalModelCatalog,
  options?: { readonly maxEntries?: number; readonly maxDepth?: number },
): readonly FormalModelHint[] {
  const rootReal = tryRealpath(resolve(worktreeRoot)) ?? resolve(worktreeRoot);
  const maxEntries = options?.maxEntries ?? MAX_MODEL_SCAN_ENTRIES;
  const maxDepth = options?.maxDepth ?? MAX_MODEL_SCAN_DEPTH;

  const coveredAreas = new Set<string>();
  for (const entry of catalog?.entries ?? []) {
    for (const covered of entry.coveredFiles) {
      coveredAreas.add(covered);
    }
  }

  function isAlreadyCovered(relPath: string): boolean {
    for (const covered of coveredAreas) {
      if (relPath === covered || relPath.startsWith(covered + '/')) return true;
    }
    return false;
  }

  const filesByArea = new Map<string, string[]>();
  const visitedDirs = new Set<string>();
  let visitedEntries = 0;

  function walk(current: string, depth: number): void {
    if (visitedEntries >= maxEntries || depth > maxDepth) return;
    const real = tryRealpath(current);
    if (real === undefined || visitedDirs.has(real)) return;
    visitedDirs.add(real);

    let dirents;
    try {
      dirents = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of dirents) {
      if (visitedEntries >= maxEntries) return;
      visitedEntries += 1;
      const full = join(current, entry.name);
      let entryStat;
      try {
        entryStat = lstatSync(full);
      } catch {
        continue;
      }
      if (entryStat.isSymbolicLink()) continue;
      if (entryStat.isDirectory()) {
        if (HINT_IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
        walk(full, depth + 1);
      } else if (entryStat.isFile()) {
        if (entryStat.size > MAX_HINT_FILE_BYTES) continue;
        const rel = toPosixRelative(rootReal, full);
        if (!rel || isIgnoredHintFile(rel) || isAlreadyCovered(rel)) continue;
        const area = dirname(rel) === '.' ? rel : dirname(rel);
        const list = filesByArea.get(area) ?? [];
        list.push(rel);
        filesByArea.set(area, list);
      }
    }
  }

  walk(rootReal, 0);

  const hints: FormalModelHint[] = [];
  const sortedAreas = [...filesByArea.keys()].sort();

  for (const area of sortedAreas) {
    if (hints.length >= MAX_MODEL_HINTS) break;
    const areaFiles = (filesByArea.get(area) ?? []).sort();
    const contents = new Map<string, string>();
    for (const relFile of areaFiles) {
      try {
        contents.set(relFile, readFileSync(join(rootReal, relFile), 'utf8'));
      } catch {
        continue;
      }
    }

    for (const rule of MODEL_HINT_RULES) {
      const matchedFilesA: string[] = [];
      const matchedFilesB: string[] = [];
      for (const [relFile, text] of contents) {
        if (rule.signalA.test(text)) matchedFilesA.push(relFile);
        if (rule.signalB.test(text)) matchedFilesB.push(relFile);
      }
      if (matchedFilesA.length > 0 && matchedFilesB.length > 0) {
        const evidenceFiles = [...new Set([...matchedFilesA, ...matchedFilesB])].sort();
        hints.push({
          area,
          files: evidenceFiles,
          signals: [rule.signalALabel, rule.signalBLabel],
          question: rule.question,
        });
        break;
      }
    }
  }

  return hints;
}
