import { analyzeArchitectureSnapshot } from '../core/architecture-audit.js';
import { compareArchitectureReports, type ArchitectureAuditResult } from '../core/architecture-comparison.js';
import type { ArchitecturePolicy } from '../core/architecture-policy.js';
import { resolveArchitectureCommit } from './architecture-revision.js';
import { readArchitectureSources } from './architecture-sources.js';

export interface ArchitectureAuditOptions {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly policy: ArchitecturePolicy;
}

async function resolveRevision(repoRoot: string, label: 'base' | 'head', rev: string): Promise<string> {
  try {
    return await resolveArchitectureCommit(repoRoot, rev);
  } catch (cause) {
    throw new Error(`Invalid --${label} revision "${rev}"`, { cause });
  }
}

export async function runArchitectureAudit(options: ArchitectureAuditOptions): Promise<ArchitectureAuditResult> {
  const { repoRoot, policy } = options;
  const baseSha = await resolveRevision(repoRoot, 'base', options.baseSha);
  const headSha = await resolveRevision(repoRoot, 'head', options.headSha);
  const base = analyzeArchitectureSnapshot(await readArchitectureSources(repoRoot, baseSha), policy);
  const head = analyzeArchitectureSnapshot(await readArchitectureSources(repoRoot, headSha), policy);
  return compareArchitectureReports(baseSha, headSha, base, head);
}
