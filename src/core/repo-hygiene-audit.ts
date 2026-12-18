import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type ts from 'typescript';
import { dependencyCruiserConfigs } from './stack-detector.js';

type TypeScriptCompiler = typeof ts;
let cachedTs: TypeScriptCompiler | undefined;
async function loadTypeScript(): Promise<TypeScriptCompiler> {
  cachedTs ??= (await import('typescript')).default;
  return cachedTs;
}

export interface OversizedFile {
  readonly file: string;
  readonly lines: number;
}

export interface RepoHygieneReport {
  readonly hasDepcruiseConfig: boolean;
  readonly depcruiseConfigPath?: string;
  readonly sourceFileCount: number;
  readonly testFileCount: number;
  readonly testToSourceRatio: number;
  readonly oversizedFiles: readonly OversizedFile[];
  readonly suppressionCount: number;
  readonly score: number;
}

const defaultMaxFileLines = 500;
const skippedDirectories = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage']);
const scriptFile = /\.(?:[mc]?[jt]s|[jt]sx)$/;
const testFile = /\.(?:test|spec)\.[^/]+$/i;
const suppressionMarker = /@ts-(?:ignore|expect-error|nocheck)|eslint-disable/;

async function findDepcruiseConfig(worktreeRoot: string): Promise<string | undefined> {
  for (const name of dependencyCruiserConfigs) {
    try {
      if ((await lstat(join(worktreeRoot, name))).isFile()) return name;
    } catch (cause) {
      if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause;
    }
  }
  return undefined;
}

async function listScriptFiles(worktreeRoot: string, directory = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(worktreeRoot, directory), { withFileTypes: true })) {
    const path = directory === '' ? entry.name : `${directory}/${entry.name}`;
    if (entry.isDirectory() && !skippedDirectories.has(entry.name)) {
      files.push(...await listScriptFiles(worktreeRoot, path));
    } else if (entry.isFile() && scriptFile.test(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

function splitLines(source: string): string[] {
  const lines = source.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function commentRanges(tsCompiler: TypeScriptCompiler, file: string, source: string): ts.CommentRange[] {
  const sourceFile = tsCompiler.createSourceFile(file, source, tsCompiler.ScriptTarget.Latest, true);
  const ranges = new Map<number, ts.CommentRange>();
  const jsxTexts: ts.Node[] = [];
  function visit(node: ts.Node): void {
    if (tsCompiler.isJSDoc(node)) return;
    if (tsCompiler.isJsxText(node)) {
      jsxTexts.push(node);
      return;
    }
    const children = node.getChildren(sourceFile);
    if (children.length > 0) {
      children.forEach(visit);
      return;
    }
    for (const range of [
      ...tsCompiler.getLeadingCommentRanges(source, node.pos) ?? [],
      ...tsCompiler.getTrailingCommentRanges(source, node.end) ?? [],
    ]) {
      ranges.set(range.pos, range);
    }
  }
  visit(sourceFile);
  return [...ranges.values()].filter((range) => !jsxTexts.some((text) => range.pos >= text.pos && range.pos < text.end));
}

function countSuppressions(tsCompiler: TypeScriptCompiler, file: string, source: string): number {
  return commentRanges(tsCompiler, file, source)
    .flatMap((range) => source.slice(range.pos, range.end).split('\n'))
    .filter((line) => suppressionMarker.test(line)).length;
}

function penalized(count: number): number {
  return Math.max(0, 25 - count * 5);
}

export async function auditRepoHygiene(
  { worktreeRoot, maxFileLines = defaultMaxFileLines }: { readonly worktreeRoot: string; readonly maxFileLines?: number },
): Promise<RepoHygieneReport> {
  const depcruiseConfigPath = await findDepcruiseConfig(worktreeRoot);
  const files = await listScriptFiles(worktreeRoot);
  const sourceFiles = files.filter((file) => !testFile.test(file));
  const oversizedFiles: OversizedFile[] = [];
  let suppressionCount = 0;
  if (sourceFiles.length > 0) {
    const tsCompiler = await loadTypeScript();
    for (const file of sourceFiles) {
      const source = await readFile(join(worktreeRoot, file), 'utf8');
      const lines = splitLines(source);
      if (lines.length > maxFileLines) oversizedFiles.push({ file, lines: lines.length });
      suppressionCount += countSuppressions(tsCompiler, file, source);
    }
  }
  oversizedFiles.sort((a, b) => b.lines - a.lines || (a.file < b.file ? -1 : 1));

  const hasDepcruiseConfig = depcruiseConfigPath !== undefined;
  const sourceFileCount = sourceFiles.length;
  const testFileCount = files.length - sourceFileCount;
  const testToSourceRatio = sourceFileCount === 0 ? 0 : Number((testFileCount / sourceFileCount).toFixed(2));
  const score = (hasDepcruiseConfig ? 25 : 0)
    + penalized(oversizedFiles.length)
    + penalized(suppressionCount)
    + (testToSourceRatio >= 0.5 ? 25 : Math.round(testToSourceRatio * 50));

  return {
    hasDepcruiseConfig,
    ...(depcruiseConfigPath === undefined ? {} : { depcruiseConfigPath }),
    sourceFileCount,
    testFileCount,
    testToSourceRatio,
    oversizedFiles,
    suppressionCount,
    score,
  };
}
