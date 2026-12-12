import { spawn } from 'node:child_process';
import { execGit } from '../core/git.js';
import {
  analyzeArchitectureSnapshot,
  isArchitectureSourcePath,
  ratchetFindings,
} from '../core/architecture-audit.js';
import type {
  ArchitectureFinding,
  ArchitectureModuleSummary,
  ArchitecturePolicy,
  ArchitectureProposal,
  MigrationEdit,
} from '../core/architecture-audit.js';

export interface ArchitectureAuditOptions {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly policy: ArchitecturePolicy;
}

export interface ArchitectureAuditResult {
  readonly status: 'pass' | 'fail';
  readonly baseSha: string;
  readonly headSha: string;
  readonly findings: readonly ArchitectureFinding[];
  readonly blocking: readonly ArchitectureFinding[];
  readonly modules: readonly ArchitectureModuleSummary[];
  readonly proposals: readonly ArchitectureProposal[];
  readonly migrationPreview: readonly MigrationEdit[];
  readonly sourceFiles: number;
}

const maxSourceBytes = 1024 * 1024;

async function resolveCommit(repoRoot: string, rev: string): Promise<string> {
  if (rev.startsWith('-') || rev === '') throw new Error(`Invalid git revision "${rev}"`);
  return (await execGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`])).trim();
}

async function listBlobs(repoRoot: string, commit: string): Promise<{ path: string; object: string }[]> {
  const listing = await execGit(repoRoot, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  const blobs: { path: string; object: string }[] = [];
  for (const record of listing.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, object] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    if (type === 'blob' && mode !== '120000' && object !== undefined && isArchitectureSourcePath(path)) blobs.push({ path, object });
  }
  return blobs;
}

function catFileBatch(repoRoot: string, objects: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['cat-file', '--batch'], { cwd: repoRoot, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`git cat-file failed: ${Buffer.concat(errors).toString('utf8')}`));
    });
    child.stdin.end(`${objects.join('\n')}\n`);
  });
}

async function readCommitSources(repoRoot: string, commit: string): Promise<Map<string, string>> {
  const blobs = await listBlobs(repoRoot, commit);
  const output = await catFileBatch(repoRoot, blobs.map((blob) => blob.object));
  const sources = new Map<string, string>();
  let offset = 0;
  for (const blob of blobs) {
    const newline = output.indexOf(0x0a, offset);
    const [, type, size] = output.subarray(offset, newline).toString('utf8').split(' ');
    const length = Number(size);
    if (type !== 'blob' || !Number.isInteger(length)) throw new Error(`Unexpected git object ${blob.object} for ${blob.path}`);
    const start = newline + 1;
    if (length <= maxSourceBytes) sources.set(blob.path, output.subarray(start, start + length).toString('utf8'));
    offset = start + length + 1;
  }
  return sources;
}

export async function runArchitectureAudit(options: ArchitectureAuditOptions): Promise<ArchitectureAuditResult> {
  const [baseSha, headSha] = await Promise.all([
    resolveCommit(options.repoRoot, options.baseSha),
    resolveCommit(options.repoRoot, options.headSha),
  ]);
  const [baseSources, headSources] = await Promise.all([
    readCommitSources(options.repoRoot, baseSha),
    readCommitSources(options.repoRoot, headSha),
  ]);
  const base = analyzeArchitectureSnapshot(baseSources, options.policy);
  const head = analyzeArchitectureSnapshot(headSources, options.policy);
  const findings = ratchetFindings(head.findings, base.findings);
  const blocking = findings.filter((finding) => finding.introduced);
  return {
    status: blocking.length === 0 ? 'pass' : 'fail',
    baseSha,
    headSha,
    findings,
    blocking,
    modules: head.modules,
    proposals: head.proposals,
    migrationPreview: head.migrationPreview,
    sourceFiles: head.sourceFiles,
  };
}
