import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { analyzeArchitectureSnapshot } from '../core/architecture-audit.js';
import { compareArchitectureReports } from '../core/architecture-comparison.js';
import { isArchitectureSourcePath } from '../core/architecture-paths.js';
import type { ArchitectureFinding } from '../core/architecture-ratchet.js';
import { execGit, tryListWorktreeFilesFast } from '../core/git.js';
import type { EnforcedArchitecturePolicy, GateFinding, RatchetedCheckResult } from '../types.js';
import { readArchitectureSources } from './architecture-sources.js';

export interface ArchitectureGateOptions {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly policy: EnforcedArchitecturePolicy;
  readonly full?: boolean;
  readonly readBaseSources?: (repoRoot: string, baseSha: string) => Promise<ReadonlyMap<string, string>>;
}

async function readRegularFile(path: string): Promise<string | undefined> {
  try {
    return (await lstat(path)).isFile() ? await readFile(path, 'utf8') : undefined;
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined;
    throw error;
  }
}

async function readWorktreeSources(repoRoot: string): Promise<ReadonlyMap<string, string>> {
  const paths = await tryListWorktreeFilesFast(repoRoot, 'cached-and-others')
    ?? (await execGit(repoRoot, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])).split('\0');
  const sources = new Map<string, string>();
  for (const path of new Set(paths.filter(isArchitectureSourcePath))) {
    const text = await readRegularFile(join(repoRoot, path));
    if (text !== undefined) sources.set(path, text);
  }
  return sources;
}

function toGateFinding({ ruleId, file, line, column, message, fixHint }: ArchitectureFinding): GateFinding {
  return {
    tool: 'architecture', ruleId, file, line, column, severity: 'error',
    message: fixHint === '' ? message : `${message} (${fixHint})`,
  };
}

export async function runGateArchitectureCheck(options: ArchitectureGateOptions): Promise<RatchetedCheckResult> {
  const { repoRoot, baseSha, policy } = options;
  const startedAt = performance.now();
  const baseSources = options.full === true
    ? new Map<string, string>()
    : await (options.readBaseSources ?? readArchitectureSources)(repoRoot, baseSha);
  const compared = compareArchitectureReports(
    baseSha,
    'WORKTREE',
    analyzeArchitectureSnapshot(baseSources, policy),
    analyzeArchitectureSnapshot(await readWorktreeSources(repoRoot), policy),
  );
  const introduced = compared.blocking.map(toGateFinding);
  const blocking = policy.enforce === 'advisory' ? [] : introduced;
  const passed = blocking.length === 0;
  return {
    tool: 'architecture',
    mode: 'diff-files',
    status: passed ? 'pass' : 'fail',
    evidence: 'static',
    execution: passed ? 'success' : 'failure',
    durationMs: performance.now() - startedAt,
    blocking,
    ...(policy.enforce === 'advisory' && introduced.length > 0 ? { advisoryFindings: introduced } : {}),
    suppressedBaselineCount: compared.findings.length - compared.blocking.length,
    command: 'svega check (architecture)',
  };
}
