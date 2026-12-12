import { posix } from 'node:path';
import ts from 'typescript';

const snapshotRoot = '/svega-snapshot';
const compilerOptions: ts.CompilerOptions = {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowJs: true,
};

export function createSnapshotResolver(files: ReadonlySet<string>): (from: string, specifier: string) => string | undefined {
  const relativePath = (path: string): string => posix.relative(snapshotRoot, path);
  const host: ts.ModuleResolutionHost = {
    fileExists: (path) => files.has(relativePath(path)),
    readFile: () => undefined,
  };
  return (from, specifier) => {
    if (!/^\.\.?(?:\/|$)/.test(specifier)) return undefined;
    const joined = posix.join(posix.dirname(from), specifier);
    if (joined === '..' || joined.startsWith('../')) return undefined;
    const resolved = ts.resolveModuleName(specifier, posix.join(snapshotRoot, from), compilerOptions, host).resolvedModule;
    return resolved === undefined ? undefined : relativePath(resolved.resolvedFileName);
  };
}
