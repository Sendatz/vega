import { globSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`);
}

function isIgnoredPath(path: string): boolean {
  return path.split(sep).some((name) => name === '.git' || name === 'node_modules');
}

function findingPath(root: string, file: string): string {
  return relative(root, resolve(root, file)).split(sep).join('/');
}

function expandWorkspace(root: string, pattern: string): string[] {
  if (!pattern || !isInside(root, resolve(root, pattern))) return [];
  const fromRoot = findingPath(root, pattern);
  if (fromRoot === '') return [root];
  if (!/[*?[\]{}]/.test(fromRoot)) {
    return isIgnoredPath(fromRoot) ? [] : [resolve(root, fromRoot)];
  }
  return globSync(fromRoot, { cwd: root, exclude: isIgnoredPath })
    .filter((path) => !isIgnoredPath(path)).map((path) => resolve(root, path));
}

export function workspaceDirectories(root: string, patterns: readonly string[]): string[] {
  if (patterns.length === 0) return [];
  const canonicalRoot = realpathSync(root);
  const excluded = patterns.filter((pattern) => pattern.startsWith('!'))
    .flatMap((pattern) => expandWorkspace(root, pattern.slice(1)));
  const candidates = patterns.filter((pattern) => !pattern.startsWith('!')).flatMap((pattern) => expandWorkspace(root, pattern));
  return [...new Set(candidates)].filter((path) => !excluded.some((directory) => isInside(directory, path))
    && statSync(path, { throwIfNoEntry: false })?.isDirectory() && isInside(canonicalRoot, realpathSync(path))).sort();
}

export function typecheckConfigNames(vue: boolean): readonly string[] {
  return vue ? ['tsconfig.app.json', 'tsconfig.json', 'jsconfig.json'] : ['tsconfig.json', 'jsconfig.json'];
}

export function typecheckConfigPaths(root: string, workspaces: readonly string[], vue: boolean): readonly string[] {
  const directories = [root, ...workspaceDirectories(root, workspaces)];
  const configNames = typecheckConfigNames(vue);
  const configurations = new Set(directories.flatMap((directory) => {
    const config = configNames.map((name) => join(directory, name))
      .find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
    return config === undefined ? [] : [config];
  }));
  return [...configurations];
}

export function isJsSyntaxFile(path: string): boolean {
  return /\.(?:js|mjs|cjs)$/i.test(path);
}
