import { join } from 'node:path';
import { execGit, tryDiffLooseRawEntries, tryDiffLooseTreeNumstat } from './core/git.js';
import { assessLandingRiskFromDiff, type LandingDiffFile } from './core/landing.js';
import { matchesProtectedPath } from './core/policy-pack.js';
import type { LandingRiskVerdict } from './core/risk-policy.js';
import type { GateLooseningFinding, ResolvedPolicySet } from './types.js';

async function collectLandingDiffStats(worktreeRoot: string, baseSha: string, headSha: string) {
  const fastRaw = await tryDiffLooseRawEntries(worktreeRoot, baseSha, headSha);
  if (fastRaw !== undefined && (!fastRaw.some((e) => e.status === 'D') || !fastRaw.some((e) => e.status === 'A'))) {
    const fastNumstat = await tryDiffLooseTreeNumstat(worktreeRoot, baseSha, headSha);
    if (fastNumstat !== undefined) {
      const fastFiles: LandingDiffFile[] = fastRaw.map((entry) => ({
        path: entry.path,
        status: entry.status === 'A' ? 'added' : entry.status === 'D' ? 'deleted' : 'modified',
      }));
      return { files: fastFiles, addedLines: fastNumstat.addedLines, deletedLines: fastNumstat.deletedLines };
    }
  }
  const [nameStatus, numstat] = await Promise.all([
    execGit(worktreeRoot, ['diff', '--name-status', '-z', '-M', `${baseSha}..${headSha}`]),
    execGit(worktreeRoot, ['diff', '--numstat', '-z', '-M', `${baseSha}..${headSha}`]),
  ]);
  const files: LandingDiffFile[] = [];
  const fields = nameStatus.split('\0').values();
  const nextPath = (label: string): string => {
    const path = fields.next().value;
    if (path === undefined || path.length === 0) throw new Error(`${label} is required`);
    return path;
  };
  for (const code of fields) {
    if (code === '') continue;
    const path = nextPath('Changed path');
    if (code.startsWith('R')) {
      files.push({ path: nextPath('Renamed path'), previousPath: path, status: 'renamed' });
    } else {
      files.push({ path, status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified' });
    }
  }
  let addedLines = 0;
  let deletedLines = 0;
  const rows = numstat.split('\0').values();
  for (const row of rows) {
    if (row === '') continue;
    const [added, deleted, ...path] = row.split('\t');
    addedLines += added === '-' ? 0 : Number(added);
    deletedLines += deleted === '-' ? 0 : Number(deleted);
    if (path.join('\t') === '') {
      rows.next();
      rows.next();
    }
  }
  return { files, addedLines, deletedLines };
}

type ProtectedPaths = ResolvedPolicySet['protectedPaths'];

export async function assessPatchRisk({ worktreeRoot, baseSha, headSha, gateLoosening, protectedPaths }: {
  readonly worktreeRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly gateLoosening: readonly GateLooseningFinding[];
  readonly protectedPaths: ProtectedPaths | Promise<ProtectedPaths>;
}): Promise<LandingRiskVerdict> {
  const [{ files, addedLines, deletedLines }, rules] = await Promise.all([
    collectLandingDiffStats(worktreeRoot, baseSha, headSha), protectedPaths,
  ]);
  const protectedPathHits = files
    .flatMap(({ path, previousPath }) => previousPath === undefined ? [path] : [path, previousPath])
    .filter((path) => rules.some((rule) => matchesProtectedPath(rule, join(worktreeRoot, path), worktreeRoot)));
  return assessLandingRiskFromDiff({ changedFiles: files, addedLines, deletedLines, protectedPathHits, gateLoosening });
}
