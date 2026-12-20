import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import {
  execGit, resolveRepositoryObjectsDirs, tryIsWorktreeCleanAtHead, tryListLooseCommitTreeEntries,
  tryListWorktreeFilesFast,
} from './git.js';

export type TestLanguageFamily = 'js-ts' | 'python' | 'go' | 'dart' | 'rust';

export interface TestUnitInventoryEntry {
  readonly path: string;
  readonly family: TestLanguageFamily;
  readonly blobOid: string;
  readonly sourceBytes: number;
}

export interface TestInventorySnapshot {
  readonly units: readonly TestUnitInventoryEntry[];
  readonly totalUnits: number;
  readonly totalSourceBytes: number;
  readonly provisional: boolean;
}

export type PairedTestUnit =
  | { readonly kind: 'unchanged'; readonly base: TestUnitInventoryEntry; readonly head: TestUnitInventoryEntry }
  | { readonly kind: 'moved'; readonly base: TestUnitInventoryEntry; readonly head: TestUnitInventoryEntry }
  | { readonly kind: 'added'; readonly head: TestUnitInventoryEntry }
  | { readonly kind: 'removed'; readonly base: TestUnitInventoryEntry };

const ignoredDirSegments = new Set([
  '.git', 'node_modules', 'dist', 'build', 'coverage', 'vendor', 'target', '.dart_tool', '.next', '.nuxt', 'out',
]);

const jsTsTestSuffix = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/i;
const jsTsUnderTestsDir = /(?:^|\/)__tests__\/[^/]+\.(?:[cm]?[jt]s|[jt]sx)$/i;
const jsTsFixtureOrDts = /(?:\.d\.[cm]?ts$|\.(?:test|spec)\.fixture\.(?:[cm]?[jt]s|[jt]sx)$)/i;
const pythonTestFile = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/;
const goTestFile = /_test\.go$/;
const dartTestFile = /(?:^|\/)test\/.+_test\.dart$/;
const rustIntegrationTestFile = /(?:^|\/)tests\/.+\.rs$/;

export function classifyRecognizedTestPath(rawPath: string): TestLanguageFamily | undefined {
  const normalized = rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (normalized === '' || normalized.startsWith('/') || normalized.includes('\0')) return undefined;
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || ignoredDirSegments.has(segment)) return undefined;
  }
  if (!jsTsFixtureOrDts.test(normalized) && (jsTsTestSuffix.test(normalized) || jsTsUnderTestsDir.test(normalized))) {
    return 'js-ts';
  }
  if (pythonTestFile.test(normalized)) return 'python';
  if (goTestFile.test(normalized)) return 'go';
  if (dartTestFile.test(normalized)) return 'dart';
  if (rustIntegrationTestFile.test(normalized)) return 'rust';
  return undefined;
}

export function buildTestInventorySnapshot(
  entries: readonly TestUnitInventoryEntry[],
  provisional = false,
): TestInventorySnapshot {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  let totalSourceBytes = 0;
  for (const unit of sorted) {
    totalSourceBytes += unit.sourceBytes;
  }
  return {
    units: sorted,
    totalUnits: sorted.length,
    totalSourceBytes,
    provisional,
  };
}

export function pairTestInventoryUnits(
  baseSnapshot: TestInventorySnapshot,
  headSnapshot: TestInventorySnapshot,
): readonly PairedTestUnit[] {
  const baseByPath = new Map(baseSnapshot.units.map((unit) => [unit.path, unit]));
  const unmatchedHead: TestUnitInventoryEntry[] = [];
  const paired: PairedTestUnit[] = [];
  const matchedBasePaths = new Set<string>();

  for (const headUnit of headSnapshot.units) {
    const samePathBase = baseByPath.get(headUnit.path);
    if (samePathBase !== undefined) {
      matchedBasePaths.add(samePathBase.path);
      paired.push({ kind: 'unchanged', base: samePathBase, head: headUnit });
    } else {
      unmatchedHead.push(headUnit);
    }
  }

  const unmatchedBase = baseSnapshot.units.filter((unit) => !matchedBasePaths.has(unit.path));
  const baseBlobCounts = new Map<string, number>();
  for (const unit of unmatchedBase) {
    baseBlobCounts.set(unit.blobOid, (baseBlobCounts.get(unit.blobOid) ?? 0) + 1);
  }
  const headBlobCounts = new Map<string, number>();
  for (const unit of unmatchedHead) {
    headBlobCounts.set(unit.blobOid, (headBlobCounts.get(unit.blobOid) ?? 0) + 1);
  }
  const uniqueBaseByBlob = new Map<string, TestUnitInventoryEntry>();
  for (const unit of unmatchedBase) {
    if (baseBlobCounts.get(unit.blobOid) === 1 && headBlobCounts.get(unit.blobOid) === 1) {
      uniqueBaseByBlob.set(unit.blobOid, unit);
    }
  }

  const movedBasePaths = new Set<string>();
  for (const headUnit of unmatchedHead) {
    const movedBase = uniqueBaseByBlob.get(headUnit.blobOid);
    if (movedBase !== undefined) {
      movedBasePaths.add(movedBase.path);
      paired.push({ kind: 'moved', base: movedBase, head: headUnit });
    } else {
      paired.push({ kind: 'added', head: headUnit });
    }
  }

  for (const baseUnit of unmatchedBase) {
    if (!movedBasePaths.has(baseUnit.path)) {
      paired.push({ kind: 'removed', base: baseUnit });
    }
  }

  return paired;
}

function tryReadLooseBlobByteLength(objectsDirs: readonly string[], oid: string): number | undefined {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) return undefined;
  for (const dir of objectsDirs) {
    const objPath = join(dir, oid.slice(0, 2), oid.slice(2));
    const st = statSync(objPath, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > 1_048_576) continue;
    try {
      const raw = inflateSync(readFileSync(objPath));
      const nul = raw.indexOf(0);
      if (nul < 6 || raw.subarray(0, 5).toString('latin1') !== 'blob ') return undefined;
      const parsed = Number(raw.subarray(5, nul).toString('latin1'));
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function readGitBlobSizes(
  worktreeRoot: string,
  oids: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  const uniqueOids = [...new Set(oids)];
  const sizes = new Map<string, number>();
  if (uniqueOids.length === 0) return sizes;

  const objectsDirs = await resolveRepositoryObjectsDirs(worktreeRoot);
  const missing: string[] = [];
  if (objectsDirs !== undefined) {
    for (const oid of uniqueOids) {
      const size = tryReadLooseBlobByteLength(objectsDirs, oid);
      if (size !== undefined) sizes.set(oid, size);
      else missing.push(oid);
    }
  } else {
    missing.push(...uniqueOids);
  }

  if (missing.length > 0) {
    const stdout = await new Promise<string>((resolveOut, rejectOut) => {
      const child = execFile(
        'git',
        ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
        { cwd: worktreeRoot, maxBuffer: 16 * 1024 * 1024 },
        (err, out) => (err ? rejectOut(err) : resolveOut(out)),
      );
      child.stdin?.end(`${missing.join('\n')}\n`);
    });
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      const parts = trimmed.split(' ');
      const oid = parts[0];
      const type = parts[1];
      const rawSize = parts[2];
      if (oid !== undefined && type === 'blob' && rawSize !== undefined) {
        const parsed = Number(rawSize);
        if (Number.isSafeInteger(parsed) && parsed >= 0) {
          sizes.set(oid, parsed);
        }
      }
    }
  }

  return sizes;
}

export async function collectRevisionTestInventory(
  worktreeRoot: string,
  revision: string,
): Promise<TestInventorySnapshot> {
  const candidates: { readonly path: string; readonly family: TestLanguageFamily; readonly blobOid: string }[] = [];
  const fastTree = await tryListLooseCommitTreeEntries(worktreeRoot, revision);
  if (fastTree !== undefined) {
    for (const item of fastTree) {
      if (item.mode !== '100644' && item.mode !== '100755') continue;
      const family = classifyRecognizedTestPath(item.path);
      if (family === undefined) continue;
      candidates.push({ path: item.path, family, blobOid: item.oid });
    }
  } else {
    const rawTree = await execGit(worktreeRoot, ['ls-tree', '-r', '-z', '--full-tree', revision]);
    for (const record of rawTree.split('\0')) {
      if (record === '') continue;
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const meta = record.slice(0, tab).trim().split(/\s+/);
      const type = meta[1];
      const oid = meta[2];
      const filePath = record.slice(tab + 1);
      if (type !== 'blob' || oid === undefined) continue;
      const family = classifyRecognizedTestPath(filePath);
      if (family === undefined) continue;
      candidates.push({ path: filePath, family, blobOid: oid });
    }
  }
  const sizes = await readGitBlobSizes(worktreeRoot, candidates.map((item) => item.blobOid));
  const entries: TestUnitInventoryEntry[] = candidates.map((item) => {
    const sourceBytes = sizes.get(item.blobOid);
    if (sourceBytes === undefined) {
      throw new Error(`Unable to determine blob byte size for ${item.path} (${item.blobOid})`);
    }
    return { ...item, sourceBytes };
  });
  return buildTestInventorySnapshot(entries, false);
}

export async function collectWorkingTreeTestInventory(
  worktreeRoot: string,
): Promise<TestInventorySnapshot> {
  const fastPaths = await tryListWorktreeFilesFast(worktreeRoot, 'cached-and-others');
  const allPaths = fastPaths !== undefined
    ? [...fastPaths]
    : [...new Set((await execGit(worktreeRoot, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean))];
  const fastClean = await tryIsWorktreeCleanAtHead(worktreeRoot);
  const provisional = fastClean !== undefined
    ? !fastClean
    : (await execGit(worktreeRoot, ['status', '--porcelain', '--untracked-files=all'])).trim().length > 0;

  const recognized: { readonly path: string; readonly family: TestLanguageFamily }[] = [];
  for (const relPath of allPaths) {
    const family = classifyRecognizedTestPath(relPath);
    if (family !== undefined) recognized.push({ path: relPath, family });
  }

  const entries = (await Promise.all(recognized.map(async ({ path, family }): Promise<TestUnitInventoryEntry | undefined> => {
    const absPath = join(worktreeRoot, path);
    try {
      const st = await lstat(absPath);
      if (!st.isFile()) return undefined;
      const bytes = await readFile(absPath);
      const blobOid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      return { path, family, blobOid, sourceBytes: bytes.length };
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    }
  }))).filter((entry): entry is TestUnitInventoryEntry => entry !== undefined);

  return buildTestInventorySnapshot(entries, provisional);
}
