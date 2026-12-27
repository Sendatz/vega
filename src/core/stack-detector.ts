import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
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

function readRootEntries(
  worktreeRoot: string,
  preloadedEntries?: readonly Dirent[],
): { readonly files: ReadonlySet<string>; readonly dirs: ReadonlySet<string> } {
  const files = new Set<string>();
  const dirs = new Set<string>();
  let entries: readonly Dirent[];
  if (preloadedEntries !== undefined) {
    entries = preloadedEntries;
  } else {
    try {
      entries = readdirSync(worktreeRoot, { withFileTypes: true });
    } catch {
      return { files, dirs };
    }
  }
  for (const entry of entries) {
    if (entry.isFile()) files.add(entry.name);
    else if (entry.isDirectory()) dirs.add(entry.name);
    else if (entry.isSymbolicLink()) {
      const st = statSync(join(worktreeRoot, entry.name), { throwIfNoEntry: false });
      if (st?.isFile()) files.add(entry.name);
      else if (st?.isDirectory()) dirs.add(entry.name);
    }
  }
  return { files, dirs };
}

interface PreloadedRootInputs {
  readonly rootEntries?: readonly Dirent[] | undefined;
  readonly manifest?: Record<string, unknown> | undefined;
}

export function detectPackageManager(
  worktreeRoot: string,
  preloaded?: PreloadedRootInputs,
): PackageManager | undefined {
  const root = readRootEntries(worktreeRoot, preloaded?.rootEntries);
  for (const [file, manager] of lockfiles) {
    if (root.files.has(file)) return manager;
  }

  if (!root.files.has('package.json')) return undefined;
  const manifest = preloaded !== undefined && 'manifest' in preloaded ? preloaded.manifest : readManifest(worktreeRoot);
  const field = manifest?.packageManager;
  const manager = typeof field === 'string' ? field.split('@', 1)[0] : undefined;
  return manager === 'pnpm' || manager === 'yarn' || manager === 'bun' ? manager : 'npm';
}

export function detectWorkspaceSelection(
  worktreeRoot: string,
  preloaded?: PreloadedRootInputs,
): { readonly workspaceRoots: readonly string[]; readonly inferred: boolean } {
  const root = readRootEntries(worktreeRoot, preloaded?.rootEntries);
  const declared = declaredWorkspaceRoots(worktreeRoot, root, preloaded);
  return {
    workspaceRoots: declared ?? inferredSourceRoots(worktreeRoot, root),
    inferred: declared === undefined || declared.length === 0,
  };
}

export function detectWorkspaceRoots(
  worktreeRoot: string,
  preloaded?: PreloadedRootInputs,
): readonly string[] {
  return detectWorkspaceSelection(worktreeRoot, preloaded).workspaceRoots;
}

export function isInferredWorkspaceRoots(worktreeRoot: string, workspaceRoots: readonly string[]): boolean {
  if (workspaceRoots.length === 0) return true;
  const root = readRootEntries(worktreeRoot);
  if (declaredWorkspaceRoots(worktreeRoot, root) !== undefined) return false;
  const inferred = inferredSourceRoots(worktreeRoot, root);
  return inferred.length === workspaceRoots.length && inferred.every((name, index) => name === workspaceRoots[index]);
}

function declaredWorkspaceRoots(
  worktreeRoot: string,
  root = readRootEntries(worktreeRoot),
  preloaded?: { readonly manifest?: Record<string, unknown> | undefined },
): readonly string[] | undefined {
  if (root.files.has('pnpm-workspace.yaml')) {
    const packages = readPnpmPackages(readFileSync(join(worktreeRoot, 'pnpm-workspace.yaml'), 'utf8'));
    if (packages !== undefined) return packages;
  }

  if (!root.files.has('package.json')) return undefined;
  const manifest = preloaded !== undefined && 'manifest' in preloaded ? preloaded.manifest : readManifest(worktreeRoot);
  const workspaces = manifest?.workspaces;
  const packages = isRecord(workspaces) ? workspaces.packages : workspaces;
  if (Array.isArray(packages)) {
    const values: readonly unknown[] = packages;
    return values.filter((value): value is string => typeof value === 'string' && value.trim() !== '');
  }
  return undefined;
}

function inferredSourceRoots(_worktreeRoot: string, root: { readonly dirs: ReadonlySet<string> }): readonly string[] {
  const nextRoots = ['app', 'pages'].filter((name) => root.dirs.has(name));
  if (nextRoots.length > 0) return nextRoots;
  return root.dirs.has('src') ? ['src'] : [];
}

export function detectStack(worktreeRoot: string, preloaded?: PreloadedRootInputs): StackId {
  const root = readRootEntries(worktreeRoot, preloaded?.rootEntries);
  const manifest = !root.files.has('package.json') ? undefined
    : preloaded !== undefined && 'manifest' in preloaded ? preloaded.manifest : readManifest(worktreeRoot);
  const dependencies = new Set(
    [manifest?.dependencies, manifest?.devDependencies, manifest?.peerDependencies, manifest?.optionalDependencies]
      .filter(isRecord)
      .flatMap(Object.keys),
  );

  if (dependencies.has('next')) return 'nextjs';
  if (dependencies.has('@nestjs/core')) return 'nestjs';
  if (dependencies.has('vue') && (dependencies.has('vite') || dependencies.has('vue-tsc'))) return 'vue';
  if (root.files.has('pubspec.yaml')) return 'flutter';
  if (dependencies.has('@modelcontextprotocol/sdk')) return 'mcp';
  if ([...root.files].some((name) => name.endsWith('.tf')) || hasSubdirTerraformFiles(worktreeRoot, root.dirs)) return 'infra';
  if (root.files.has('tsconfig.json') || dependencies.has('typescript')) return 'node-ts';
  return 'generic';
}

const ignoredTerraformDirs = new Set(['.git', '.terraform', 'node_modules']);

function hasSubdirTerraformFiles(worktreeRoot: string, rootDirs: ReadonlySet<string>): boolean {
  const directories: string[] = [];
  for (const name of rootDirs) {
    if (!ignoredTerraformDirs.has(name)) directories.push(join(worktreeRoot, name));
  }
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
