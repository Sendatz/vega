import { existsSync, readFileSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { dirname, join, posix, relative, resolve } from 'node:path';
import ts from 'typescript';
import type { TestImpactSelection } from '../types.js';
import { execGit, tryFindUniqueLooseMergeBase, tryListDirtyWorkingTreePaths, tryListWorktreeFilesFast } from './git.js';
import { collectWorkingTreeTestInventory } from './test-inventory.js';
import { changedPaths, readRevisionFile, resolveCommit, resolveFirstExistingCommitRef } from './verdict-ledger.js';

export interface SelectAffectedTestUnitsInput {
  readonly worktreeRoot: string;
  readonly baseRef?: string;
}

const VIRTUAL_ROOT = '/svega-impact';

const IGNORED_SEGMENTS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'coverage', 'vendor', 'target', '.dart_tool', '.next', '.nuxt', 'out',
]);

const RUNTIME_MODULE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const DECLARATION_EXT = /\.d\.[cm]?ts$/i;

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice('node:'.length) : `node:${m}`)),
]);

const DEFAULT_BASE_CANDIDATES = [
  'refs/remotes/origin/HEAD',
  'refs/remotes/origin/main',
  'refs/heads/main',
  'refs/remotes/origin/master',
  'refs/heads/master',
  'refs/heads/trunk',
] as const;

function normalizeRelPath(rawPath: string): string {
  return rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function isRuntimeJsTsModulePath(rawPath: string): boolean {
  const normalized = normalizeRelPath(rawPath);
  if (normalized === '' || normalized.startsWith('/') || normalized.includes('\0')) return false;
  for (const segment of normalized.split('/')) {
    if (segment === '' || segment === '.' || segment === '..' || IGNORED_SEGMENTS.has(segment)) return false;
  }
  return RUNTIME_MODULE_EXT.test(normalized) && !DECLARATION_EXT.test(normalized);
}

interface ModuleImportFacts {
  readonly specifiers: readonly string[];
  readonly hasDynamicImport: boolean;
}

export function extractModuleImportFacts(filePath: string, sourceText: string): ModuleImportFacts {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];
  let hasDynamicImport = false;

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const mod = node.moduleSpecifier;
      if (mod !== undefined) {
        if (ts.isStringLiteralLike(mod)) specifiers.push(mod.text);
        else hasDynamicImport = true;
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expr = node.moduleReference.expression;
      if (ts.isStringLiteralLike(expr)) specifiers.push(expr.text);
      else hasDynamicImport = true;
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        specifiers.push(node.argument.literal.text);
      } else {
        hasDynamicImport = true;
      }
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        if (arg !== undefined && ts.isStringLiteralLike(arg)) specifiers.push(arg.text);
        else hasDynamicImport = true;
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        const arg = node.arguments[0];
        if (arg !== undefined && ts.isStringLiteralLike(arg)) specifiers.push(arg.text);
        else hasDynamicImport = true;
      } else if (
        ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
        && node.expression.expression.text === 'require'
        && node.expression.name.text === 'resolve'
      ) {
        const arg = node.arguments[0];
        if (arg !== undefined && ts.isStringLiteralLike(arg)) specifiers.push(arg.text);
        else hasDynamicImport = true;
      }
    } else if (
      ts.isNewExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'URL'
      && node.arguments !== undefined
      && node.arguments.length === 2
    ) {
      const [firstArg, secondArg] = node.arguments;
      const isImportMetaUrl = secondArg !== undefined
        && ts.isPropertyAccessExpression(secondArg)
        && secondArg.name.text === 'url'
        && ts.isMetaProperty(secondArg.expression);
      if (isImportMetaUrl) {
        if (firstArg !== undefined && ts.isStringLiteralLike(firstArg)) specifiers.push(firstArg.text);
        else hasDynamicImport = true;
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { specifiers, hasDynamicImport };
}

interface ParsedTsPathAliases {
  readonly baseUrlRel?: string;
  readonly paths?: ts.MapLike<string[]>;
}

function loadRepoTsPathAliases(worktreeRoot: string): ParsedTsPathAliases {
  const tsconfigPath = join(worktreeRoot, 'tsconfig.json');
  if (!existsSync(tsconfigPath)) return {};
  try {
    const readRes = ts.readConfigFile(tsconfigPath, (p) => readFileSync(p, 'utf8'));
    if (readRes.error !== undefined || !readRes.config) return {};
    const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, worktreeRoot);
    const baseUrlRel = parsed.options.baseUrl === undefined
      ? undefined
      : normalizeRelPath(relative(worktreeRoot, resolve(worktreeRoot, parsed.options.baseUrl)));
    return {
      ...(baseUrlRel === undefined ? {} : { baseUrlRel }),
      ...(parsed.options.paths === undefined ? {} : { paths: parsed.options.paths }),
    };
  } catch {
    return {};
  }
}

function loadWorkspacePackageEntries(
  worktreeRoot: string,
  allFilePaths: readonly string[],
): ReadonlyMap<string, string> {
  const packageJsonFiles = allFilePaths.filter((p) => p !== 'package.json' && p.endsWith('/package.json')
    && !p.split('/').some((s) => IGNORED_SEGMENTS.has(s)));
  const map = new Map<string, string>();
  for (const pkgRel of packageJsonFiles) {
    try {
      const raw = JSON.parse(readFileSync(join(worktreeRoot, pkgRel), 'utf8')) as unknown;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      if (typeof rec.name !== 'string' || rec.name.trim() === '') continue;
      const pkgDir = posix.dirname(pkgRel);
      let entryCandidate: string | undefined;
      if (typeof rec.exports === 'string') {
        entryCandidate = posix.normalize(posix.join(pkgDir, rec.exports));
      } else if (typeof rec.exports === 'object' && rec.exports !== null && !Array.isArray(rec.exports)) {
        const dot = (rec.exports as Record<string, unknown>)['.'];
        if (typeof dot === 'string') entryCandidate = posix.normalize(posix.join(pkgDir, dot));
        else if (typeof dot === 'object' && dot !== null) {
          const dotRec = dot as Record<string, unknown>;
          const sub = dotRec.import ?? dotRec.default ?? dotRec.require;
          if (typeof sub === 'string') entryCandidate = posix.normalize(posix.join(pkgDir, sub));
        }
      }
      if (entryCandidate === undefined && typeof rec.main === 'string') {
        entryCandidate = posix.normalize(posix.join(pkgDir, rec.main));
      }
      map.set(rec.name, entryCandidate ?? posix.join(pkgDir, 'src/index.ts'));
    } catch {
      continue;
    }
  }
  return map;
}

function matchesConfiguredPathsPrefix(specifier: string, paths: ts.MapLike<string[]> | undefined): boolean {
  if (paths === undefined) return false;
  for (const pattern of Object.keys(paths)) {
    const starIdx = pattern.indexOf('*');
    if (starIdx < 0) {
      if (specifier === pattern) return true;
    } else {
      const prefix = pattern.slice(0, starIdx);
      const suffix = pattern.slice(starIdx + 1);
      if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) return true;
    }
  }
  return false;
}

type SpecifierResolution =
  | { readonly kind: 'internal'; readonly target: string }
  | { readonly kind: 'external' }
  | { readonly kind: 'unresolved' };

function createImpactModuleResolver(
  knownModules: ReadonlySet<string>,
  aliases: ParsedTsPathAliases,
  workspacePackages: ReadonlyMap<string, string>,
): (fromFile: string, rawSpecifier: string) => SpecifierResolution {
  const cleanSpec = (s: string) => s.split(/[?#]/, 1)[0] ?? s;
  const virtualBaseUrl = aliases.baseUrlRel !== undefined
    ? (aliases.baseUrlRel === '' ? VIRTUAL_ROOT : posix.join(VIRTUAL_ROOT, aliases.baseUrlRel))
    : (aliases.paths !== undefined ? VIRTUAL_ROOT : undefined);

  const compilerOptions: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    ...(virtualBaseUrl === undefined ? {} : { baseUrl: virtualBaseUrl }),
    ...(aliases.paths === undefined ? {} : { paths: aliases.paths }),
  };

  const toRel = (virtualPath: string): string => posix.relative(VIRTUAL_ROOT, virtualPath);
  const host: ts.ModuleResolutionHost = {
    fileExists: (virtualPath) => knownModules.has(toRel(virtualPath)),
    readFile: () => undefined,
  };

  const resolveVirtual = (fromFile: string, spec: string): string | undefined => {
    const resolvedMod = ts.resolveModuleName(spec, posix.join(VIRTUAL_ROOT, fromFile), compilerOptions, host).resolvedModule;
    if (resolvedMod === undefined) return undefined;
    const rel = toRel(resolvedMod.resolvedFileName);
    return knownModules.has(rel) ? rel : undefined;
  };

  return (fromFile, rawSpecifier) => {
    const spec = cleanSpec(rawSpecifier.trim());
    if (spec === '') return { kind: 'unresolved' };
    if (spec.startsWith('node:') || NODE_BUILTINS.has(spec)) return { kind: 'external' };

    const isRelative = spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..';
    if (isRelative) {
      const joined = posix.normalize(posix.join(posix.dirname(fromFile), spec));
      if (joined === '..' || joined.startsWith('../')) return { kind: 'unresolved' };
      const target = resolveVirtual(fromFile, spec);
      return target !== undefined ? { kind: 'internal', target } : { kind: 'unresolved' };
    }

    for (const [pkgName, entryHint] of workspacePackages) {
      if (spec === pkgName || spec.startsWith(`${pkgName}/`)) {
        const subSpec = spec === pkgName
          ? `./${entryHint}`
          : `./${posix.join(dirname(entryHint).replaceAll('\\', '/'), spec.slice(pkgName.length + 1))}`;
        const target = resolveVirtual('package.json', subSpec)
          ?? (knownModules.has(entryHint) ? entryHint : undefined);
        return target !== undefined ? { kind: 'internal', target } : { kind: 'unresolved' };
      }
    }

    if (matchesConfiguredPathsPrefix(spec, aliases.paths) || aliases.baseUrlRel !== undefined) {
      const target = resolveVirtual(fromFile, spec);
      if (target !== undefined) return { kind: 'internal', target };
      if (matchesConfiguredPathsPrefix(spec, aliases.paths)) return { kind: 'unresolved' };
    }

    if (spec.startsWith('/') || spec.startsWith('file:')) {
      return { kind: 'unresolved' };
    }

    return { kind: 'external' };
  };
}

async function listDirtyWorkingTreePaths(worktreeRoot: string): Promise<readonly string[]> {
  const fast = await tryListDirtyWorkingTreePaths(worktreeRoot);
  if (fast !== undefined) {
    return [...new Set(fast.map(normalizeRelPath).filter((p) => p !== ''))].sort();
  }
  const [unstaged, staged, untracked] = await Promise.all([
    execGit(worktreeRoot, ['diff', '--name-only', '--no-renames', '-z', 'HEAD', '--']).catch(() => ''),
    execGit(worktreeRoot, ['diff', '--name-only', '--no-renames', '--cached', '-z', '--']).catch(() => ''),
    execGit(worktreeRoot, ['ls-files', '--others', '--exclude-standard', '-z']).catch(() => ''),
  ]);
  const paths = new Set<string>();
  for (const chunk of [unstaged, staged, untracked]) {
    for (const entry of chunk.split('\0')) {
      const norm = normalizeRelPath(entry);
      if (norm !== '') paths.add(norm);
    }
  }
  return [...paths].sort();
}

async function resolveImpactBase(
  worktreeRoot: string,
  explicitBaseRef: string | undefined,
  dirtyPaths: readonly string[],
): Promise<{ readonly baseRef: string; readonly baseSha: string }> {
  const headSha = await resolveCommit(worktreeRoot, 'HEAD');
  if (explicitBaseRef !== undefined) {
    const baseSha = await resolveCommit(worktreeRoot, explicitBaseRef);
    return { baseRef: explicitBaseRef, baseSha };
  }
  if (dirtyPaths.length > 0) {
    return { baseRef: 'HEAD', baseSha: headSha };
  }
  const foundTrunk = await resolveFirstExistingCommitRef(worktreeRoot, DEFAULT_BASE_CANDIDATES);
  if (foundTrunk !== undefined && foundTrunk.sha !== headSha) {
    const mergeBase = (await tryFindUniqueLooseMergeBase(worktreeRoot, foundTrunk.sha, headSha))
      ?? (await execGit(worktreeRoot, ['merge-base', foundTrunk.sha, headSha]).catch(() => '')).trim();
    if (mergeBase !== '' && mergeBase !== headSha) {
      return { baseRef: foundTrunk.ref, baseSha: mergeBase };
    }
  }
  return { baseRef: 'HEAD', baseSha: headSha };
}

export async function selectAffectedTestUnits(
  input: SelectAffectedTestUnitsInput,
): Promise<TestImpactSelection> {
  const worktreeRoot = resolve(input.worktreeRoot);
  const [headInventory, dirtyPaths] = await Promise.all([
    collectWorkingTreeTestInventory(worktreeRoot),
    listDirtyWorkingTreePaths(worktreeRoot),
  ]);
  const { baseRef, baseSha } = await resolveImpactBase(worktreeRoot, input.baseRef, dirtyPaths);
  const headSha = await resolveCommit(worktreeRoot, 'HEAD');

  const committedChanges = baseSha === headSha ? [] : await changedPaths(worktreeRoot, `${baseSha}..${headSha}`);
  const changedSet = new Set<string>(dirtyPaths);
  const baseCandidatePaths = new Set<string>();
  for (const item of committedChanges) {
    if (item.before !== undefined) {
      const norm = normalizeRelPath(item.before);
      changedSet.add(norm);
      baseCandidatePaths.add(norm);
    }
    if (item.after !== undefined) {
      changedSet.add(normalizeRelPath(item.after));
    }
  }
  for (const dirty of dirtyPaths) {
    baseCandidatePaths.add(dirty);
  }

  const changedFiles = [...changedSet].sort();
  const allUnits = headInventory.units.map((u) => u.path);

  if (headInventory.totalUnits === 0 || changedFiles.length === 0) {
    return {
      baseRef,
      baseSha,
      changedFiles,
      mode: 'empty',
      selectedUnits: [],
      totalUnits: headInventory.totalUnits,
      reasons: {},
    };
  }

  const widen = (widenedReason: string): TestImpactSelection => ({
    baseRef,
    baseSha,
    changedFiles,
    mode: 'widened-full',
    selectedUnits: allUnits,
    totalUnits: headInventory.totalUnits,
    widenedReason,
    reasons: Object.fromEntries(allUnits.map((u) => [u, [widenedReason]])),
  });

  if (headInventory.units.some((u) => u.family !== 'js-ts')) {
    return widen('non-js-ts-test-units');
  }

  for (const changedPath of changedFiles) {
    if (!isRuntimeJsTsModulePath(changedPath)) {
      return widen(`non-module-change:${changedPath}`);
    }
  }

  const fastFiles = await tryListWorktreeFilesFast(worktreeRoot, 'cached-and-others');
  const rawFiles = fastFiles !== undefined
    ? [...fastFiles]
    : (await execGit(worktreeRoot, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']))
        .split('\0')
        .filter(Boolean);

  const normalizedFiles = [...new Set(rawFiles.map(normalizeRelPath))];
  const worktreeModuleTexts = new Map<string, string>();
  await Promise.all(
    normalizedFiles.filter(isRuntimeJsTsModulePath).map(async (relPath) => {
      const abs = join(worktreeRoot, relPath);
      const st = await lstat(abs).catch(() => undefined);
      if (st?.isFile()) {
        const content = await readFile(abs, 'utf8').catch(() => undefined);
        if (content !== undefined) worktreeModuleTexts.set(relPath, content);
      }
    }),
  );

  const baseModuleTexts = new Map<string, string>();
  await Promise.all(
    [...baseCandidatePaths].filter(isRuntimeJsTsModulePath).map(async (relPath) => {
      const content = await readRevisionFile(worktreeRoot, baseSha, relPath).catch(() => undefined);
      if (content !== undefined) baseModuleTexts.set(relPath, content);
    }),
  );

  const knownModules = new Set<string>([
    ...worktreeModuleTexts.keys(),
    ...baseModuleTexts.keys(),
  ]);

  const aliases = loadRepoTsPathAliases(worktreeRoot);
  const workspacePackages = loadWorkspacePackageEntries(worktreeRoot, normalizedFiles);
  const resolveSpecifier = createImpactModuleResolver(knownModules, aliases, workspacePackages);

  const reverseDeps = new Map<string, Set<string>>();
  const addEdge = (importer: string, dependency: string): void => {
    if (importer === dependency) return;
    let set = reverseDeps.get(dependency);
    if (set === undefined) {
      set = new Set<string>();
      reverseDeps.set(dependency, set);
    }
    set.add(importer);
  };

  for (const modPath of [...knownModules].sort()) {
    const snapshots: string[] = [];
    const currentText = worktreeModuleTexts.get(modPath);
    if (currentText !== undefined) snapshots.push(currentText);
    const baseText = baseModuleTexts.get(modPath);
    if (baseText !== undefined && baseText !== currentText) snapshots.push(baseText);

    for (const text of snapshots) {
      const facts = extractModuleImportFacts(modPath, text);
      if (facts.hasDynamicImport) {
        return widen(`dynamic-import:${modPath}`);
      }
      for (const spec of facts.specifiers) {
        const resolved = resolveSpecifier(modPath, spec);
        if (resolved.kind === 'unresolved') {
          return widen(`unresolved-import:${modPath}:${spec}`);
        }
        if (resolved.kind === 'internal') {
          addEdge(modPath, resolved.target);
        }
      }
    }
  }

  const visited = new Set<string>();
  const rootCauseByNode = new Map<string, Set<string>>();
  const queue: string[] = [];

  for (const changedPath of changedFiles) {
    visited.add(changedPath);
    rootCauseByNode.set(changedPath, new Set([changedPath]));
    queue.push(changedPath);
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    const causes = rootCauseByNode.get(current) ?? new Set([current]);
    const dependents = reverseDeps.get(current);
    if (dependents === undefined) continue;
    for (const dependent of dependents) {
      let depCauses = rootCauseByNode.get(dependent);
      if (depCauses === undefined) {
        depCauses = new Set<string>();
        rootCauseByNode.set(dependent, depCauses);
      }
      for (const c of causes) depCauses.add(c);
      if (!visited.has(dependent)) {
        visited.add(dependent);
        queue.push(dependent);
      }
    }
  }

  const selectedUnits = allUnits.filter((unitPath) => visited.has(unitPath));
  if (selectedUnits.length === 0) {
    return {
      baseRef,
      baseSha,
      changedFiles,
      mode: 'empty',
      selectedUnits: [],
      totalUnits: headInventory.totalUnits,
      reasons: {},
    };
  }

  const reasons: Record<string, readonly string[]> = {};
  for (const unitPath of selectedUnits) {
    const causes = [...(rootCauseByNode.get(unitPath) ?? [])].sort();
    reasons[unitPath] = causes.map((c) => (c === unitPath ? 'direct-change' : `depends-on:${c}`));
  }

  return {
    baseRef,
    baseSha,
    changedFiles,
    mode: 'subset',
    selectedUnits,
    totalUnits: headInventory.totalUnits,
    reasons,
  };
}
