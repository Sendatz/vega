import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { PackageManager, StackId } from '../types.js';

export const playwrightConfigs = ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs'] as const;
export const dependencyCruiserConfigs = ['.dependency-cruiser.cjs', '.dependency-cruiser.js'] as const;

const lockfiles: ReadonlyArray<readonly [string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
  ['package-lock.json', 'npm'],
];

export function computeWorktreeId(worktreeRoot: string): string {
  return createHash('sha256').update(worktreeRoot).digest('hex').slice(0, 12);
}

export function detectPackageManager(worktreeRoot: string): PackageManager | undefined {
  for (const [file, manager] of lockfiles) {
    if (isFile(join(worktreeRoot, file))) return manager;
  }

  const manifestPath = join(worktreeRoot, 'package.json');
  if (!isFile(manifestPath)) return undefined;
  const field = readManifest(worktreeRoot)?.packageManager;
  const manager = typeof field === 'string' ? field.split('@', 1)[0] : undefined;
  return manager === 'pnpm' || manager === 'yarn' || manager === 'bun' ? manager : 'npm';
}

export function detectWorkspaceRoots(worktreeRoot: string): readonly string[] {
  return declaredWorkspaceRoots(worktreeRoot) ?? inferredSourceRoots(worktreeRoot);
}

export function isInferredWorkspaceRoots(worktreeRoot: string, workspaceRoots: readonly string[]): boolean {
  if (workspaceRoots.length === 0) return true;
  if (declaredWorkspaceRoots(worktreeRoot) !== undefined) return false;
  const inferred = inferredSourceRoots(worktreeRoot);
  return inferred.length === workspaceRoots.length && inferred.every((name, index) => name === workspaceRoots[index]);
}

function declaredWorkspaceRoots(worktreeRoot: string): readonly string[] | undefined {
  const workspaceFile = join(worktreeRoot, 'pnpm-workspace.yaml');
  if (isFile(workspaceFile)) {
    const packages = readPnpmPackages(readFileSync(workspaceFile, 'utf8'));
    if (packages !== undefined) return packages;
  }

  const workspaces = readManifest(worktreeRoot)?.workspaces;
  const packages = isRecord(workspaces) ? workspaces.packages : workspaces;
  if (Array.isArray(packages)) {
    const values: readonly unknown[] = packages;
    return values.filter((value): value is string => typeof value === 'string' && value.trim() !== '');
  }
  return undefined;
}

function inferredSourceRoots(worktreeRoot: string): readonly string[] {
  const nextRoots = ['app', 'pages'].filter((name) => isDirectory(join(worktreeRoot, name)));
  if (nextRoots.length > 0) return nextRoots;
  return isDirectory(join(worktreeRoot, 'src')) ? ['src'] : [];
}

export function detectStack(worktreeRoot: string): StackId {
  const manifest = readManifest(worktreeRoot);
  const dependencies = new Set(
    [manifest?.dependencies, manifest?.devDependencies, manifest?.peerDependencies, manifest?.optionalDependencies]
      .filter(isRecord)
      .flatMap(Object.keys),
  );

  if (dependencies.has('next')) return 'nextjs';
  if (dependencies.has('@nestjs/core')) return 'nestjs';
  if (dependencies.has('vue') && (dependencies.has('vite') || dependencies.has('vue-tsc'))) return 'vue';
  if (isFile(join(worktreeRoot, 'pubspec.yaml'))) return 'flutter';
  if (dependencies.has('@modelcontextprotocol/sdk')) return 'mcp';
  if (isDirectory(worktreeRoot) && hasTerraformFiles(worktreeRoot)) return 'infra';
  if (isFile(join(worktreeRoot, 'tsconfig.json')) || dependencies.has('typescript')) return 'node-ts';
  return 'generic';
}

const ignoredTerraformDirs = new Set(['.git', '.terraform', 'node_modules']);

function hasTerraformFiles(worktreeRoot: string): boolean {
  const directories = [worktreeRoot];
  for (let directory = directories.pop(); directory !== undefined; directory = directories.pop()) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.tf')) return true;
      if (entry.isDirectory() && !ignoredTerraformDirs.has(entry.name)) directories.push(join(directory, entry.name));
    }
  }
  return false;
}

const packagesKey = /^(?:packages|'packages'|"packages")\s*:\s*(.*)$/;
const yamlCommentOrQuote = /"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|(?:^|[ \t]+)#.*$/g;

function readPnpmPackages(yaml: string): readonly string[] | undefined {
  const lines = yaml.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) =>
    line.replace(yamlCommentOrQuote, (match) => /^["']/.test(match) ? match : '').trimEnd(),
  );
  const firstEntry = lines.find((line) => line !== '' && !/^(?:---|\.\.\.|%.*)$/.test(line));
  const rootIndent = firstEntry?.search(/\S/) ?? 0;
  for (const [index, line] of lines.entries()) {
    if (line.search(/\S/) !== rootIndent) continue;
    const declaration = packagesKey.exec(line.slice(rootIndent))?.[1];
    if (declaration === undefined) continue;
    const followingLines = lines.slice(index + 1);
    if (declaration.startsWith('[')) {
      const sequence = /^\[((?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^"'\]])*)\]/.exec(
        [declaration, ...followingLines].join('\n'),
      )?.[1];
      const values = sequence?.match(/"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^,\s][^,]*/g) ?? [];
      return values.map(readYamlString).filter(Boolean);
    }

    const packages: string[] = [];
    if (declaration !== '') return packages;
    for (const entry of followingLines) {
      if (entry.trim() === '') continue;
      const value = /^\s*-\s+(.*)$/.exec(entry)?.[1];
      if (value === undefined) break;
      const pattern = readYamlString(value);
      if (pattern) packages.push(pattern);
    }
    return packages;
  }
  return undefined;
}

function readYamlString(value: string): string {
  const text = value.trim();
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      const decoded: unknown = JSON.parse(text);
      if (typeof decoded === 'string') return decoded;
    } catch {
      return text.slice(1, -1);
    }
  }
  return text;
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function readManifest(worktreeRoot: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(join(worktreeRoot, 'package.json'), 'utf8'));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
