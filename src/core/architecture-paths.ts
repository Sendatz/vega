import type { ArchitectureModule, ArchitecturePolicy } from './architecture-policy.js';

const scriptExtensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;
const testFilePattern = /(?:\.(?:test|spec)\.[^/]+$|(?:^|\/)__tests__\/)/;

export function moduleOf(policy: ArchitecturePolicy, file: string): ArchitectureModule | undefined {
  let best: ArchitectureModule | undefined;
  for (const entry of policy.modules) {
    if (file !== entry.root && !file.startsWith(`${entry.root}/`)) continue;
    if (best === undefined || entry.root.length > best.root.length) best = entry;
  }
  return best;
}

export function isArchitectureSourcePath(path: string): boolean {
  return scriptExtensions.some((extension) => path.endsWith(extension));
}

export function isArchitectureTestPath(path: string): boolean {
  return testFilePattern.test(path);
}
