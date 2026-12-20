import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, extname, join, resolve, sep } from 'node:path';
import ts from 'typescript';

export const MODULE_FOOTPRINT_BOUNDARY = 'literal-import-closure-v1' as const;

export interface UnitModuleFootprint {
  readonly unitPath: string;
  readonly moduleBytes: number;
  readonly moduleCount: number;
  readonly unresolvedSpecifiers: readonly string[];
}

interface ScannedModuleNode {
  readonly byteLength: number;
  readonly deps: readonly string[];
  readonly unresolved: readonly string[];
}

const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
]);

const DECLARATION_SUFFIX = /\.d\.[cm]?ts$/i;

function extractRuntimeLiteralSpecifiers(filePath: string, text: string): readonly string[] {
  if (!/\.([cm]?ts|tsx)$/i.test(filePath)) {
    const pre = ts.preProcessFile(text, true, true);
    const unique = new Set<string>();
    for (const ref of pre.importedFiles) {
      const trimmed = ref.fileName.trim();
      if (trimmed !== '') unique.add(trimmed);
    }
    return [...unique];
  }

  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, false);
  const specs = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (node.importClause?.isTypeOnly === true) return;
      if (
        node.importClause !== undefined
        && node.importClause.name === undefined
        && node.importClause.namedBindings !== undefined
        && ts.isNamedImports(node.importClause.namedBindings)
        && node.importClause.namedBindings.elements.length > 0
        && node.importClause.namedBindings.elements.every((el) => el.isTypeOnly)
      ) {
        return;
      }
      if (ts.isStringLiteralLike(node.moduleSpecifier)) {
        const trimmed = node.moduleSpecifier.text.trim();
        if (trimmed !== '') specs.add(trimmed);
      }
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly) return;
      if (
        node.exportClause !== undefined
        && ts.isNamedExports(node.exportClause)
        && node.exportClause.elements.length > 0
        && node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        return;
      }
      if (node.moduleSpecifier !== undefined && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const trimmed = node.moduleSpecifier.text.trim();
        if (trimmed !== '') specs.add(trimmed);
      }
      return;
    }
    if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0];
      if (arg0 !== undefined && ts.isStringLiteralLike(arg0)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const trimmed = arg0.text.trim();
          if (trimmed !== '') specs.add(trimmed);
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
          const trimmed = arg0.text.trim();
          if (trimmed !== '') specs.add(trimmed);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...specs];
}

const ESM_RESOLVE_OPTIONS: ts.CompilerOptions = {
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  allowJs: true,
  resolveJsonModule: true,
};

function normalizedUtf8ByteLength(text: string): number {
  const normalized = text.includes('\r\n') ? text.replaceAll('\r\n', '\n') : text;
  return Buffer.byteLength(normalized, 'utf8');
}

function isInsideDirectory(targetReal: string, rootReal: string): boolean {
  return targetReal === rootReal || targetReal.startsWith(`${rootReal}${sep}`);
}

function isInsideNodeModules(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/');
  return normalized.includes('/node_modules/');
}

function candidatePathsForRelativeSpecifier(baseAbs: string, rawSpecifier: string): readonly string[] {
  if (/\.js$/i.test(rawSpecifier)) {
    const stem = baseAbs.slice(0, -3);
    return [`${stem}.ts`, `${stem}.tsx`, baseAbs];
  }
  if (/\.mjs$/i.test(rawSpecifier)) {
    const stem = baseAbs.slice(0, -4);
    return [`${stem}.mts`, baseAbs];
  }
  if (/\.cjs$/i.test(rawSpecifier)) {
    const stem = baseAbs.slice(0, -4);
    return [`${stem}.cts`, baseAbs];
  }
  if (/\.jsx$/i.test(rawSpecifier)) {
    const stem = baseAbs.slice(0, -4);
    return [`${stem}.tsx`, baseAbs];
  }
  const ext = extname(baseAbs).toLowerCase();
  if (CODE_EXTENSIONS.has(ext) || ext === '.json') {
    return [baseAbs];
  }
  return [
    baseAbs,
    `${baseAbs}.ts`,
    `${baseAbs}.tsx`,
    `${baseAbs}.mts`,
    `${baseAbs}.cts`,
    `${baseAbs}.js`,
    `${baseAbs}.mjs`,
    `${baseAbs}.cjs`,
    `${baseAbs}.json`,
    join(baseAbs, 'index.ts'),
    join(baseAbs, 'index.tsx'),
    join(baseAbs, 'index.js'),
    join(baseAbs, 'index.mjs'),
    join(baseAbs, 'index.cjs'),
  ];
}

function mapDeclarationToRuntimeSibling(resolvedFile: string): string | undefined {
  if (/\.d\.ts$/i.test(resolvedFile)) {
    const stem = resolvedFile.slice(0, -5);
    for (const cand of [`${stem}.js`, `${stem}.mjs`, `${stem}.cjs`, `${stem}.ts`]) {
      if (statSync(cand, { throwIfNoEntry: false })?.isFile()) return cand;
    }
    return undefined;
  }
  if (/\.d\.mts$/i.test(resolvedFile)) {
    const stem = resolvedFile.slice(0, -6);
    for (const cand of [`${stem}.mjs`, `${stem}.js`, `${stem}.mts`]) {
      if (statSync(cand, { throwIfNoEntry: false })?.isFile()) return cand;
    }
    return undefined;
  }
  if (/\.d\.cts$/i.test(resolvedFile)) {
    const stem = resolvedFile.slice(0, -6);
    for (const cand of [`${stem}.cjs`, `${stem}.js`, `${stem}.cts`]) {
      if (statSync(cand, { throwIfNoEntry: false })?.isFile()) return cand;
    }
    return undefined;
  }
  return resolvedFile;
}

export function computeTestModuleFootprints(options: {
  readonly worktreeRoot: string;
  readonly units: readonly { readonly unitPath: string; readonly runnablePath?: string }[];
}): ReadonlyMap<string, UnitModuleFootprint> {
  const rootAbs = resolve(options.worktreeRoot);
  let rootReal: string;
  try {
    rootReal = realpathSync(rootAbs);
  } catch {
    return new Map();
  }

  const requireByDir = new Map<string, NodeJS.Require>();
  const getRequireForFile = (filePath: string): NodeJS.Require => {
    const dir = dirname(filePath);
    let req = requireByDir.get(dir);
    if (req === undefined) {
      req = createRequire(join(dir, '__svega_footprint__.js'));
      requireByDir.set(dir, req);
    }
    return req;
  };

  const resolveSpecifier = (
    specifier: string,
    fromRealFile: string,
    fromWorktreeSource: boolean,
  ): { readonly resolved?: string; readonly unresolved?: string } => {
    if (specifier === '' || isBuiltin(specifier) || isBuiltin(`node:${specifier}`)) {
      return {};
    }
    if (specifier.includes('?') || specifier.includes('#') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier)) {
      return fromWorktreeSource ? { unresolved: specifier } : {};
    }

    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const baseAbs = resolve(dirname(fromRealFile), specifier);
      for (const cand of candidatePathsForRelativeSpecifier(baseAbs, specifier)) {
        const st = statSync(cand, { throwIfNoEntry: false });
        if (!st?.isFile()) continue;
        let candReal: string;
        try {
          candReal = realpathSync(cand);
        } catch {
          continue;
        }
        if (fromWorktreeSource && !isInsideDirectory(candReal, rootReal)) {
          return { unresolved: `escaped-root:${specifier}` };
        }
        return { resolved: candReal };
      }
      return fromWorktreeSource ? { unresolved: specifier } : {};
    }

    if (specifier.startsWith('/')) {
      return fromWorktreeSource ? { unresolved: specifier } : {};
    }

    try {
      const req = getRequireForFile(fromRealFile);
      const resolvedPkg = req.resolve(specifier);
      if (isBuiltin(resolvedPkg) || isBuiltin(`node:${resolvedPkg}`)) return {};
      const realPkg = realpathSync(resolvedPkg);
      return { resolved: realPkg };
    } catch {
      const tsResolved = ts.resolveModuleName(specifier, fromRealFile, ESM_RESOLVE_OPTIONS, ts.sys).resolvedModule;
      if (tsResolved?.resolvedFileName !== undefined) {
        const runtimeTarget = mapDeclarationToRuntimeSibling(tsResolved.resolvedFileName);
        if (runtimeTarget !== undefined) {
          try {
            return { resolved: realpathSync(runtimeTarget) };
          } catch {}
        }
      }
      return fromWorktreeSource ? { unresolved: specifier } : {};
    }
  };

  const scannedByRealPath = new Map<string, ScannedModuleNode>();

  const scanFile = (realFilePath: string): ScannedModuleNode => {
    const existing = scannedByRealPath.get(realFilePath);
    if (existing !== undefined) return existing;

    const placeholder: ScannedModuleNode = { byteLength: 0, deps: [], unresolved: [] };
    scannedByRealPath.set(realFilePath, placeholder);

    if (DECLARATION_SUFFIX.test(realFilePath)) {
      return placeholder;
    }

    let text: string;
    try {
      text = readFileSync(realFilePath, 'utf8');
    } catch {
      return placeholder;
    }

    const byteLength = normalizedUtf8ByteLength(text);
    const ext = extname(realFilePath).toLowerCase();
    if (!CODE_EXTENSIONS.has(ext)) {
      const leafNode: ScannedModuleNode = { byteLength, deps: [], unresolved: [] };
      scannedByRealPath.set(realFilePath, leafNode);
      return leafNode;
    }

    const fromWorktreeSource = isInsideDirectory(realFilePath, rootReal) && !isInsideNodeModules(realFilePath);
    const uniqueSpecs = extractRuntimeLiteralSpecifiers(realFilePath, text);

    const deps: string[] = [];
    const seenDeps = new Set<string>();
    const unresolved: string[] = [];
    for (const spec of uniqueSpecs) {
      const outcome = resolveSpecifier(spec, realFilePath, fromWorktreeSource);
      if (outcome.resolved !== undefined && !seenDeps.has(outcome.resolved)) {
        seenDeps.add(outcome.resolved);
        deps.push(outcome.resolved);
      } else if (outcome.unresolved !== undefined) {
        unresolved.push(outcome.unresolved);
      }
    }

    const node: ScannedModuleNode = { byteLength, deps, unresolved };
    scannedByRealPath.set(realFilePath, node);
    for (const dep of deps) {
      if (!scannedByRealPath.has(dep)) scanFile(dep);
    }
    return node;
  };

  const results = new Map<string, UnitModuleFootprint>();

  for (const item of options.units) {
    const srcCandidate = resolve(rootAbs, item.unitPath);
    const srcStat = lstatSync(srcCandidate, { throwIfNoEntry: false });
    const chosenPath = srcStat?.isFile() && !srcStat.isSymbolicLink()
      ? srcCandidate
      : (item.runnablePath !== undefined ? resolve(rootAbs, item.runnablePath) : undefined);
    if (chosenPath === undefined) continue;

    let entryReal: string;
    try {
      const st = lstatSync(chosenPath, { throwIfNoEntry: false });
      if (!st?.isFile() || st.isSymbolicLink()) continue;
      entryReal = realpathSync(chosenPath);
    } catch {
      continue;
    }
    if (!isInsideDirectory(entryReal, rootReal)) continue;

    scanFile(entryReal);

    const visited = new Set<string>();
    const queue: string[] = [entryReal];
    visited.add(entryReal);
    let totalBytes = 0;
    const unresolvedSet = new Set<string>();

    while (queue.length > 0) {
      const cur = queue.pop();
      if (cur === undefined) continue;
      const node = scannedByRealPath.get(cur) ?? scanFile(cur);
      totalBytes += node.byteLength;
      for (const u of node.unresolved) unresolvedSet.add(u);
      for (const dep of node.deps) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }

    results.set(item.unitPath, {
      unitPath: item.unitPath,
      moduleBytes: totalBytes,
      moduleCount: visited.size,
      unresolvedSpecifiers: [...unresolvedSet].sort(),
    });
  }

  return results;
}
