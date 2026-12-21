import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  BootstrapProposal, BootstrapSelection, BootstrapState, CustomCheckDefinition, FormalModelCatalog,
  FormalModelHint, InstructionCandidate, MistakeClass, PackLayer, PackageManager, PolicyPackManifest,
  ProposalDisposition, ProposalItem, ProtectedPathRule, ReviewCriterion, SkillExtensionDefinition, TestModeSpec,
  VerifyPackConfig, VerifyTarget, VerifyTargetKind,
} from '../types.js';
import { applyEvolvedRulesToPack } from './evolve.js';
import { discoverRepoConventions, discoverRepoSkills } from './extensions.js';
import { discoverModelCatalog, scanModelHints } from './model-catalog.js';
import { assertPolicyPackCapabilities, compareSemver, validatePolicyPack } from './policy-pack.js';
import { detectPackageManager, detectWorkspaceRoots, playwrightConfigs } from './stack-detector.js';

export type {
  BootstrapProposal, BootstrapSelection, BootstrapState, InstructionCandidate,
  ProposalDisposition, ProposalItem,
};

export interface BootstrapInput {
  readonly worktreeRoot: string;
  readonly repo: { readonly org?: string; readonly name: string };
  readonly existing?: PolicyPackManifest;
  readonly applied?: BootstrapState;
  readonly mined?: readonly MistakeClass[];
  readonly pstackEnabled: boolean;
  readonly packId?: string;
  readonly packFormalDirs?: readonly {
    readonly dir: string;
    readonly packId?: string;
    readonly packScope?: PackLayer;
  }[];
  readonly modelHints?: boolean;
}

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_WORKFLOW_FILES = 50;
const MAX_LINE_LENGTH = 2000;
const MAX_PR_CRITERIA = 20;
const MAX_PR_TITLE_LENGTH = 120;
const MAX_INSTRUCTION_CANDIDATES = 40;
const MAX_INSTRUCTION_TEXT_LENGTH = 300;
const VALID_PACK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SAFE_SCRIPT_NAME = /^[A-Za-z0-9_:./@-]+$/;
const SAFE_WORKFLOW_CMD = /^[A-Za-z0-9_@./:=-]+( [A-Za-z0-9_@./:=-]+)*$/;

const WORKFLOW_DENY_FIRST_WORD = new Set([
  'sudo', 'curl', 'wget', 'ssh', 'git', 'gh', 'docker', 'terraform', 'kubectl', 'aws', 'gcloud', 'az',
]);

const WEB_DEPENDENCIES = new Set([
  'next', 'vite', 'react-scripts', '@sveltejs/kit', 'nuxt', 'astro', '@angular/core', '@remix-run/dev',
]);

const API_DEPENDENCIES = new Set([
  'express', 'fastify', '@nestjs/core', 'koa', 'hono', '@hapi/hapi',
]);

const EXECUTABLE_NAMES = new Set([
  'rm', 'git', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'node', 'sh', 'bash', 'zsh', 'curl', 'wget',
  'docker', 'kubectl', 'terraform', 'tofu', 'prisma', 'psql', 'mysql', 'sudo', 'chmod', 'chown',
  'mv', 'cp', 'dd', 'kill', 'pkill', 'make', 'cargo', 'go', 'python', 'python3', 'pip', 'pytest',
  'flutter', 'dart', 'gh', 'aws', 'gcloud', 'az', 'drizzle-kit', 'rails', 'bundle', 'rake',
]);

const KIND_ORDER: Readonly<Record<ProposalItem['kind'], number>> = {
  check: 0,
  test: 1,
  'protected-path': 2,
  'review-criterion': 3,
  'verify-surface': 4,
  skill: 5,
  'mined-rule': 6,
  'model-dir': 7,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function canonicalRepoSelector(repo: { readonly org?: string; readonly name: string }): string {
  const org = repo.org?.trim();
  const name = repo.name.trim();
  return org !== undefined && org !== '' ? `${org}/${name}` : name;
}

export function isExclusiveRepoBinding(
  manifest: PolicyPackManifest,
  repo: { readonly org?: string; readonly name: string },
  effectiveScope?: PackLayer,
): boolean {
  const scope = effectiveScope ?? manifest.scope;
  if (scope !== 'project' || manifest.scope !== 'project') return false;
  const match = manifest.match;
  if (match === undefined) return false;
  const repos = match.repos;
  if (repos === undefined || repos.length !== 1) return false;
  if ((match.orgs?.length ?? 0) > 0) return false;
  if ((match.paths?.length ?? 0) > 0) return false;
  if ((match.stacks?.length ?? 0) > 0) return false;
  if ((match.dependencies?.length ?? 0) > 0) return false;
  if ((match.files?.length ?? 0) > 0) return false;
  const selector = repos[0];
  if (selector === undefined || /[*?[\]]/.test(selector)) return false;
  return selector === canonicalRepoSelector(repo);
}

export function derivePackId(repo: { readonly org?: string; readonly name: string }): string {
  const raw = repo.org ? `${repo.org}-${repo.name}` : repo.name;
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
  return cleaned || 'project';
}

export function validatePackId(id: string): string {
  if (!VALID_PACK_ID.test(id)) {
    throw new Error(`Invalid pack ID "${id}". Must match ^[a-z0-9][a-z0-9-]{0,63}$.`);
  }
  return id;
}

export function isValidBootstrapPackId(id: string): boolean {
  return VALID_PACK_ID.test(id);
}

export function parseBootstrapState(raw: unknown): BootstrapState | undefined {
  if (!isRecord(raw) || raw.version !== 1 || typeof raw.packId !== 'string' || !isRecord(raw.applied)) return undefined;
  const applied: Record<string, { readonly appliedAt: string }> = {};
  for (const [key, entry] of Object.entries(raw.applied)) {
    if (isRecord(entry) && typeof entry.appliedAt === 'string') {
      applied[key] = { appliedAt: entry.appliedAt };
    }
  }
  const bootstrapVersion = typeof raw.bootstrapVersion === 'string' && raw.bootstrapVersion.trim() !== ''
    ? raw.bootstrapVersion.trim()
    : undefined;
  return {
    version: 1,
    packId: raw.packId,
    ...(bootstrapVersion === undefined ? {} : { bootstrapVersion }),
    applied,
  };
}

function resolveSafeRepoPath(
  rootReal: string,
  relPath: string,
  warnings: string[],
  rootEntryNames?: ReadonlySet<string>,
): { readonly path: string; readonly isFile: boolean; readonly isDir: boolean; readonly size: number } | undefined {
  const candidate = resolve(rootReal, relPath);
  if (!isWithin(rootReal, candidate)) {
    warnings.push(`Skipped ${relPath}: path escapes the repository root.`);
    return undefined;
  }
  if (rootEntryNames !== undefined) {
    const rel = relative(rootReal, candidate);
    const firstSeg = rel.split(sep, 1)[0];
    if (firstSeg !== undefined && firstSeg !== '' && !rootEntryNames.has(firstSeg)) return undefined;
  }
  const linfo = lstatSync(candidate, { throwIfNoEntry: false });
  if (linfo === undefined) return undefined;
  let targetPath = candidate;
  let info = linfo;
  if (linfo.isSymbolicLink()) {
    try {
      targetPath = realpathSync.native(candidate);
    } catch {
      warnings.push(`Skipped ${relPath}: broken or unreadable symbolic link.`);
      return undefined;
    }
    if (!isWithin(rootReal, targetPath)) {
      warnings.push(`Skipped ${relPath}: symbolic link points outside the repository root.`);
      return undefined;
    }
    const resolvedStat = statSync(targetPath, { throwIfNoEntry: false });
    if (resolvedStat === undefined) return undefined;
    info = resolvedStat;
  }
  return { path: targetPath, isFile: info.isFile(), isDir: info.isDirectory(), size: info.size };
}

function readRepoFile(
  rootReal: string,
  relPath: string,
  warnings: string[],
  rootEntryNames?: ReadonlySet<string>,
): string | undefined {
  const resolved = resolveSafeRepoPath(rootReal, relPath, warnings, rootEntryNames);
  if (resolved === undefined || !resolved.isFile) return undefined;
  if (resolved.size > MAX_FILE_BYTES) {
    warnings.push(`Skipped ${relPath}: file exceeds 1 MiB limit.`);
    return undefined;
  }
  try {
    return readFileSync(resolved.path, 'utf8');
  } catch (error) {
    warnings.push(`Skipped ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function slugify(value: string, maxLength = 40): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/, '') || 'item';
}

function uniqueSlug(base: string, seen: Set<string>): string {
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      return candidate;
    }
  }
}

interface WorkflowCommandEntry {
  readonly command: string;
  readonly sourceFile: string;
  readonly line: number;
}

function extractWorkflowCommands(
  rootReal: string,
  warnings: string[],
  rootEntryNames?: ReadonlySet<string>,
): {
  readonly commands: readonly WorkflowCommandEntry[];
  readonly skippedCount: number;
} {
  const dirInfo = resolveSafeRepoPath(rootReal, '.github/workflows', warnings, rootEntryNames);
  if (dirInfo === undefined || !dirInfo.isDir) return { commands: [], skippedCount: 0 };

  let entries: readonly string[];
  try {
    entries = readdirSync(dirInfo.path, { withFileTypes: true })
      .filter((entry) => /\.(?:yml|yaml)$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    warnings.push(`Could not read .github/workflows: ${error instanceof Error ? error.message : String(error)}`);
    return { commands: [], skippedCount: 0 };
  }

  if (entries.length > MAX_WORKFLOW_FILES) {
    warnings.push(`Found ${entries.length} workflow files; only the first ${MAX_WORKFLOW_FILES} were scanned.`);
    entries = entries.slice(0, MAX_WORKFLOW_FILES);
  }

  const commands: WorkflowCommandEntry[] = [];
  for (const name of entries) {
    const relPath = `.github/workflows/${name}`;
    const text = readRepoFile(rootReal, relPath, warnings);
    if (text === undefined) continue;
    const lines = text.split(/\r?\n/);
    let blockIndent: number | undefined;

    for (let index = 0; index < lines.length; index++) {
      const rawLine = lines[index];
      if (rawLine === undefined || rawLine.length > MAX_LINE_LENGTH) continue;
      const trimmed = rawLine.trim();
      const indent = rawLine.length - rawLine.trimStart().length;

      if (blockIndent !== undefined) {
        if (trimmed === '') continue;
        if (indent > blockIndent) {
          if (!trimmed.startsWith('#')) {
            commands.push({ command: trimmed, sourceFile: relPath, line: index + 1 });
          }
          continue;
        }
        blockIndent = undefined;
      }

      if (trimmed === '' || trimmed.startsWith('#')) continue;
      const runMatch = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(rawLine);
      if (runMatch === null) continue;
      const runIndent = runMatch[1]?.length ?? indent;
      const value = (runMatch[2] ?? '').trim();
      if (/^[|>][+-]?\s*(?:#.*)?$/.test(value)) {
        blockIndent = runIndent;
      } else if (value) {
        const cleaned = unquote(value);
        if (cleaned && !cleaned.startsWith('#')) {
          commands.push({ command: cleaned, sourceFile: relPath, line: index + 1 });
        }
      }
    }
  }
  return { commands, skippedCount: 0 };
}

function matchScriptConfirmation(command: string, pm: PackageManager): string | undefined {
  const normalized = command.trim().replace(/\s+/g, ' ');
  if (normalized === `${pm} test` || normalized === 'npm test') return 'test';
  for (const name of ['lint', 'typecheck', 'test', 'build', 'dev', 'start'] as const) {
    if (normalized === `${pm} run ${name}` || normalized === `${pm} ${name}`) return name;
  }
  return undefined;
}

function matchMakeConfirmation(command: string): string | undefined {
  const normalized = command.trim().replace(/\s+/g, ' ');
  for (const target of ['lint', 'typecheck', 'check', 'test', 'build'] as const) {
    if (normalized === `make ${target}`) return target;
  }
  return undefined;
}

function isSimpleEslintScript(body: string): boolean {
  const trimmed = body.trim();
  if (!/^(?:(?:npx|pnpm\s+exec|yarn\s+exec|bunx)\s+)?eslint(?:\s|$)/.test(trimmed)) return false;
  if (/[;&|<>`$]|\$\(/.test(trimmed)) return false;
  if (/\s(?:-f|--format)(?:=|\s|$)/.test(trimmed)) return false;
  return true;
}

function isBuiltinCoveredTypecheck(body: string, hasRootTsconfig: boolean): boolean {
  if (!hasRootTsconfig) return false;
  const trimmed = body.trim();
  if (/[;&|<>`$]|\$\(/.test(trimmed)) return false;
  if (/\s(?:-p|--project|-b|--build)(?:=|\s|$)/.test(trimmed)) return false;
  return /^(?:(?:npx|pnpm\s+exec|yarn|bunx)\s+)?tsc\s+--noEmit$/.test(trimmed);
}

function isNpmTestPlaceholder(body: string): boolean {
  return /echo\s+["']Error:\s*no test specified["']/i.test(body.trim());
}

function scanMakefileTargets(text: string): ReadonlyMap<string, number> {
  const targets = new Map<string, number>();
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line === undefined || line.length > MAX_LINE_LENGTH) continue;
    const match = /^(lint|typecheck|check|test|build)\s*:/.exec(line);
    if (match?.[1] !== undefined && !targets.has(match[1])) {
      targets.set(match[1], index + 1);
    }
  }
  return targets;
}

function cleanPrCheckboxTitle(raw: string): string {
  const noLinks = raw.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  return noLinks.replace(/\p{Cc}/gu, '').replace(/\s+/g, ' ').trim().slice(0, MAX_PR_TITLE_LENGTH).trim();
}

function scanPrTemplates(
  rootReal: string,
  warnings: string[],
  rootEntryNames?: ReadonlySet<string>,
): readonly {
  readonly sourceFile: string;
  readonly line: number;
  readonly rule: ReviewCriterion;
}[] {
  const candidates = ['.github/PULL_REQUEST_TEMPLATE.md', 'PULL_REQUEST_TEMPLATE.md', 'docs/PULL_REQUEST_TEMPLATE.md'];
  const results: { readonly sourceFile: string; readonly line: number; readonly rule: ReviewCriterion }[] = [];
  const slugs = new Set<string>();

  for (const relPath of candidates) {
    if (results.length >= MAX_PR_CRITERIA) break;
    const text = readRepoFile(rootReal, relPath, warnings, rootEntryNames);
    if (text === undefined) continue;
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length && results.length < MAX_PR_CRITERIA; index++) {
      const line = lines[index];
      if (line === undefined || line.length > MAX_LINE_LENGTH) continue;
      const match = /^\s*[-*]\s+\[[ xX]\]\s+(.+)$/.exec(line);
      if (match?.[1] === undefined) continue;
      const title = cleanPrCheckboxTitle(match[1]);
      if (!title) continue;
      const slug = uniqueSlug(slugify(title, 48), slugs);
      results.push({
        sourceFile: relPath,
        line: index + 1,
        rule: {
          id: `pr-${slug}`,
          title,
          description: title,
          severity: 'advisory',
          enforce: 'default',
        },
      });
    }
  }
  return results;
}

function classifyInstructionLine(line: string): InstructionCandidate['suggestedKind'] {
  const spans = [...line.matchAll(/`([^`]+)`/g)]
    .map((match) => match[1]?.trim() ?? '')
    .filter(Boolean);

  for (const span of spans) {
    const firstWord = span.split(/\s+/, 1)[0] ?? '';
    if (EXECUTABLE_NAMES.has(firstWord)) return 'blocked-command';
    if (/\s/.test(span) && /^[a-z][a-z0-9_-]*$/.test(firstWord)) return 'blocked-command';
  }
  for (const span of spans) {
    if (span.includes('/') || /\.[a-z0-9]{1,8}$/i.test(span)) return 'protected-path';
  }
  return 'review-criterion';
}

function scanInstructionCandidates(
  rootReal: string,
  warnings: string[],
  preloadedRootEntries?: readonly Dirent[],
  rootEntryNames?: ReadonlySet<string>,
): readonly InstructionCandidate[] {
  const conventions = discoverRepoConventions(rootReal, preloadedRootEntries)
    .filter((item) => item.kind !== 'pull-request-template')
    .sort((a, b) => a.path.localeCompare(b.path));

  const candidates: InstructionCandidate[] = [];
  for (const item of conventions) {
    if (candidates.length >= MAX_INSTRUCTION_CANDIDATES) break;
    const text = readRepoFile(rootReal, item.path, warnings, rootEntryNames);
    if (text === undefined) continue;
    const lines = text.split(/\r?\n/);
    let fence: string | undefined;

    for (let index = 0; index < lines.length && candidates.length < MAX_INSTRUCTION_CANDIDATES; index++) {
      const line = lines[index];
      if (line === undefined || line.length > MAX_LINE_LENGTH) continue;
      const marker = /^\s*(?:>\s*)*(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence !== undefined) {
        if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined;
        continue;
      }
      if (marker?.[1] !== undefined) {
        fence = marker[1];
        continue;
      }
      if (!/\b(?:never|do not|don't|must not)\b/i.test(line)) continue;
      const cleaned = line.replace(/\p{Cc}/gu, '').trim().slice(0, MAX_INSTRUCTION_TEXT_LENGTH).trim();
      if (!cleaned) continue;
      candidates.push({
        sourceFile: item.path,
        line: index + 1,
        text: cleaned,
        suggestedKind: classifyInstructionLine(cleaned),
      });
    }
  }
  return candidates;
}

function firstBinPath(binField: unknown): string | undefined {
  if (typeof binField === 'string' && binField.trim()) return binField.trim().replace(/^\.\//, '');
  if (isRecord(binField)) {
    for (const value of Object.values(binField)) {
      if (typeof value === 'string' && value.trim()) return value.trim().replace(/^\.\//, '');
    }
  }
  return undefined;
}

function isSafeRelativeBinPath(rootReal: string, value: string): boolean {
  if (value.length === 0 || value.startsWith('/') || value.startsWith('-') || value.includes('\\')) return false;
  if (!/^[A-Za-z0-9._/@-]+$/.test(value)) return false;
  const segments = value.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return false;
  const resolved = resolve(rootReal, value);
  const rel = relative(rootReal, resolved);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function hasWorkspaceDeclaration(
  rootReal: string,
  pkg: Record<string, unknown> | undefined,
  rootEntryNames?: ReadonlySet<string>,
): boolean {
  if (pkg !== undefined && 'workspaces' in pkg && pkg.workspaces !== undefined) {
    const ws = pkg.workspaces;
    if (Array.isArray(ws) && ws.length > 0) return true;
    if (isRecord(ws) && Array.isArray(ws.packages) && ws.packages.length > 0) return true;
  }
  if (rootEntryNames !== undefined && !rootEntryNames.has('pnpm-workspace.yaml')) return false;
  return statSync(join(rootReal, 'pnpm-workspace.yaml'), { throwIfNoEntry: false })?.isFile() ?? false;
}

type ProposalDraft = ProposalItem extends infer U
  ? U extends ProposalItem
    ? Omit<U, 'disposition'>
    : never
  : never;

function keyExistsInExisting(item: ProposalDraft, existing: PolicyPackManifest | undefined): boolean {
  if (existing === undefined) return false;
  switch (item.kind) {
    case 'check':
      return existing.checks?.some((entry) => entry.id === item.value.id) ?? false;
    case 'test':
      return existing.tests !== undefined && Object.hasOwn(existing.tests, item.mode);
    case 'protected-path':
      return existing.guard?.protectedPaths?.some((entry) => entry.id === item.value.id) ?? false;
    case 'review-criterion':
      return existing.reviewCriteria?.some((entry) => entry.id === item.value.id) ?? false;
    case 'verify-surface':
      return existing.verify?.targets?.some((entry) => entry.kind === item.value.kind) ?? false;
    case 'skill':
      return existing.skills?.some((entry) => entry.id === item.value.id) ?? false;
    case 'mined-rule': {
      const ruleId = item.value.suggestedRule.id;
      return Boolean(
        existing.guard?.protectedPaths?.some((entry) => entry.id === ruleId)
        || existing.guard?.blockedCommands?.some((entry) => entry.id === ruleId)
        || existing.checks?.some((entry) => entry.id === ruleId)
        || existing.reviewCriteria?.some((entry) => entry.id === ruleId)
        || (item.value.suggestedRule.kind === 'structured-check'
          && item.value.suggestedRule.snippet.policyPreset === 'strict'
          && existing.policyPreset === 'strict'),
      );
    }
    case 'model-dir':
      return existing.repositoryModelDirs?.includes(item.value) ?? false;
  }
}

function existingDiffersFromProposal(item: ProposalItem, existing: PolicyPackManifest | undefined): boolean {
  if (existing === undefined || item.disposition !== 'kept') return false;
  switch (item.kind) {
    case 'check': {
      const current = existing.checks?.find((entry) => entry.id === item.value.id);
      return current !== undefined && (current.command !== item.value.command || current.parser !== item.value.parser);
    }
    case 'test': {
      const current = existing.tests?.[item.mode];
      return current !== undefined && current.command !== item.value.command;
    }
    case 'protected-path': {
      const current = existing.guard?.protectedPaths?.find((entry) => entry.id === item.value.id);
      return current !== undefined && current.pattern !== item.value.pattern;
    }
    case 'review-criterion': {
      const current = existing.reviewCriteria?.find((entry) => entry.id === item.value.id);
      return current !== undefined && current.title !== item.value.title;
    }
    case 'verify-surface': {
      const current = existing.verify?.targets?.find((entry) => entry.kind === item.value.kind);
      return current !== undefined
        && (current.startCommand !== item.value.startCommand || current.checkInstructions !== item.value.checkInstructions);
    }
    case 'skill': {
      const current = existing.skills?.find((entry) => entry.id === item.value.id);
      return current !== undefined && current.path !== item.value.path;
    }
    case 'mined-rule':
      return false;
    case 'model-dir':
      return false;
  }
}

function computeDisposition(
  item: ProposalDraft,
  existing: PolicyPackManifest | undefined,
  applied: BootstrapState | undefined,
  forcedDisposition?: ProposalDisposition,
): ProposalDisposition {
  if (forcedDisposition !== undefined) return forcedDisposition;
  if (keyExistsInExisting(item, existing)) return 'kept';
  if (applied !== undefined && Object.hasOwn(applied.applied, item.id)) return 'declined';
  return 'new';
}

export function scanRepository(input: BootstrapInput): BootstrapProposal {
  const warnings: string[] = [];
  const rootReal = realpathSync.native(input.worktreeRoot);
  const packId = input.packId !== undefined ? validatePackId(input.packId) : derivePackId(input.repo);
  const matchRepos = input.repo.org !== undefined && input.repo.org.trim() !== ''
    ? [`${input.repo.org}/${input.repo.name}`]
    : [input.repo.name];
  if (input.repo.org === undefined || input.repo.org.trim() === '') {
    warnings.push(`No origin remote found; pack match is name-only ("${input.repo.name}").`);
  }

  let rootEntries: readonly Dirent[] = [];
  try {
    rootEntries = readdirSync(rootReal, { withFileTypes: true });
  } catch {
    rootEntries = [];
  }
  const rootEntryNames = new Set(rootEntries.map((entry) => entry.name));

  let pkg: Record<string, unknown> | undefined;
  const rawPkg = readRepoFile(rootReal, 'package.json', warnings, rootEntryNames);
  if (rawPkg !== undefined) {
    try {
      const parsed: unknown = JSON.parse(rawPkg);
      if (isRecord(parsed)) pkg = parsed;
      else warnings.push('Malformed package.json: root value must be an object.');
    } catch (error) {
      warnings.push(`Malformed package.json: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const packageManager = pkg !== undefined ? detectPackageManager(rootReal, { rootEntries, manifest: pkg }) : undefined;
  const pm: PackageManager = packageManager ?? 'npm';

  if (hasWorkspaceDeclaration(rootReal, pkg, rootEntryNames)) {
    const roots = detectWorkspaceRoots(rootReal, { rootEntries, manifest: pkg });
    if (roots.length > 0) {
      warnings.push(`Workspaces (${roots.join(', ')}) were not scanned; only root scripts are proposed.`);
    }
  }

  const workflowScan = extractWorkflowCommands(rootReal, warnings, rootEntryNames);
  const confirmedScripts = new Map<string, string>();
  const confirmedMakeTargets = new Map<string, string>();
  const rawWorkflowCandidates: WorkflowCommandEntry[] = [];
  let skippedWorkflowCommands = workflowScan.skippedCount;

  for (const entry of workflowScan.commands) {
    const scriptName = matchScriptConfirmation(entry.command, pm);
    if (scriptName !== undefined) {
      if (!confirmedScripts.has(scriptName)) confirmedScripts.set(scriptName, entry.sourceFile);
      continue;
    }
    const makeTarget = matchMakeConfirmation(entry.command);
    if (makeTarget !== undefined) {
      if (!confirmedMakeTargets.has(makeTarget)) confirmedMakeTargets.set(makeTarget, entry.sourceFile);
      continue;
    }
    const trimmed = entry.command.trim().replace(/\s+/g, ' ');
    const firstWord = trimmed.split(' ', 1)[0] ?? '';
    const isNpmPublish = /^npm\s+publish(?:\s|$)/.test(trimmed);
    if (
      trimmed.includes('${{')
      || !SAFE_WORKFLOW_CMD.test(trimmed)
      || WORKFLOW_DENY_FIRST_WORD.has(firstWord)
      || isNpmPublish
    ) {
      skippedWorkflowCommands++;
      continue;
    }
    rawWorkflowCandidates.push({ ...entry, command: trimmed });
  }

  if (skippedWorkflowCommands > 0) {
    warnings.push(
      `Skipped ${skippedWorkflowCommands} workflow command${skippedWorkflowCommands === 1 ? '' : 's'} (expressions, shell operators, or denied executable).`,
    );
  }

  const items: ProposalItem[] = [];
  const addItem = (
    draft: ProposalDraft,
    forcedDisposition?: ProposalDisposition,
  ): void => {
    const disposition = computeDisposition(draft, input.existing, input.applied, forcedDisposition);
    items.push({ ...draft, disposition } as ProposalItem);
  };

  const rawScripts = pkg !== undefined && isRecord(pkg.scripts) ? pkg.scripts : undefined;
  const scripts: Partial<Record<'lint' | 'typecheck' | 'test' | 'build' | 'dev' | 'start', string>> = {};
  if (rawScripts !== undefined) {
    for (const key of Object.keys(rawScripts)) {
      if (!SAFE_SCRIPT_NAME.test(key)) {
        warnings.push(`Skipped suspicious package.json script name "${key}".`);
      }
    }
    for (const name of ['lint', 'typecheck', 'test', 'build', 'dev', 'start'] as const) {
      const value = rawScripts[name];
      if (typeof value === 'string' && value.trim() !== '') {
        if (/(?:^|[\s;&|('"`])svega(?=$|[\s;&|)'"`])/.test(value)) {
          warnings.push(`Skipped package.json script "${name}": invokes svega and would recurse into the gate.`);
        } else {
          scripts[name] = value;
        }
      }
    }
  }

  const hasRootTsconfig = resolveSafeRepoPath(rootReal, 'tsconfig.json', warnings, rootEntryNames)?.isFile ?? false;
  let hasLint = false;
  let hasTypecheck = false;
  let hasUnitTest = false;
  let hasBuild = false;

  if (scripts.lint !== undefined) {
    hasLint = true;
    const ciSource = confirmedScripts.get('lint');
    const isEslint = isSimpleEslintScript(scripts.lint);
    const check: CustomCheckDefinition = {
      id: 'lint',
      command: isEslint ? `${pm} run lint -- --format json` : `${pm} run lint`,
      parser: isEslint ? 'eslint-json' : 'exit-code',
      ratchetMode: isEslint ? 'diff-lines' : 'baseline-fingerprint',
      ...(ciSource === undefined ? {} : { required: true }),
    };
    addItem({
      kind: 'check',
      id: 'check:lint',
      sourceFile: 'package.json',
      reason: ciSource === undefined
        ? 'package.json: scripts.lint.'
        : `package.json: scripts.lint, also run by ${basename(ciSource)}.`,
      tier: 'auto',
      executes: true,
      value: check,
    });
  }

  if (scripts.typecheck !== undefined) {
    hasTypecheck = true;
    const ciSource = confirmedScripts.get('typecheck');
    const covered = isBuiltinCoveredTypecheck(scripts.typecheck, hasRootTsconfig);
    const check: CustomCheckDefinition = {
      id: 'typecheck',
      command: `${pm} run typecheck`,
      parser: 'tsc',
      ratchetMode: 'baseline-fingerprint',
      ...(ciSource === undefined ? {} : { required: true }),
    };
    addItem(
      {
        kind: 'check',
        id: 'check:typecheck',
        sourceFile: 'package.json',
        reason: covered
          ? 'Already covered by built-in TypeScript check via root tsconfig.json.'
          : ciSource === undefined
            ? 'package.json: scripts.typecheck.'
            : `package.json: scripts.typecheck, also run by ${basename(ciSource)}.`,
        tier: 'auto',
        executes: !covered,
        value: check,
      },
      covered ? 'covered-by-builtin' : undefined,
    );
  }

  if (scripts.test !== undefined && !isNpmTestPlaceholder(scripts.test)) {
    hasUnitTest = true;
    const ciSource = confirmedScripts.get('test');
    const spec: TestModeSpec = { command: `${pm} test` };
    addItem({
      kind: 'test',
      id: 'test:unit',
      mode: 'unit',
      sourceFile: 'package.json',
      reason: ciSource === undefined
        ? 'package.json: scripts.test.'
        : `package.json: scripts.test, also run by ${basename(ciSource)}.`,
      tier: 'auto',
      executes: true,
      value: spec,
    });
  }

  if (scripts.build !== undefined && confirmedScripts.has('build')) {
    hasBuild = true;
    const ciSource = confirmedScripts.get('build');
    const check: CustomCheckDefinition = {
      id: 'build',
      command: `${pm} run build`,
      parser: 'exit-code',
      ratchetMode: 'baseline-fingerprint',
      required: true,
    };
    addItem({
      kind: 'check',
      id: 'check:build',
      sourceFile: 'package.json',
      reason: `package.json: scripts.build, also run by ${basename(ciSource ?? 'ci')}.`,
      tier: 'auto',
      executes: true,
      value: check,
    });
  }

  const makefileText = readRepoFile(rootReal, 'Makefile', warnings, rootEntryNames);
  if (makefileText !== undefined) {
    const targets = scanMakefileTargets(makefileText);
    const makeCheck = (name: 'lint' | 'typecheck' | 'check' | 'build', requiredInCi: boolean, line: number): void => {
      const ciSource = confirmedMakeTargets.get(name);
      const check: CustomCheckDefinition = {
        id: name,
        command: `make ${name}`,
        parser: 'exit-code',
        ratchetMode: 'baseline-fingerprint',
        ...(requiredInCi || ciSource !== undefined ? { required: true } : {}),
      };
      addItem({
        kind: 'check',
        id: `check:${name}`,
        sourceFile: 'Makefile',
        line,
        reason: ciSource === undefined
          ? `Makefile target ${name}.`
          : `Makefile target ${name}, also run by ${basename(ciSource)}.`,
        tier: 'auto',
        executes: true,
        value: check,
      });
    };

    const lintLine = targets.get('lint');
    if (!hasLint && lintLine !== undefined) {
      hasLint = true;
      makeCheck('lint', false, lintLine);
    }
    const typecheckLine = targets.get('typecheck');
    if (!hasTypecheck && typecheckLine !== undefined) {
      hasTypecheck = true;
      makeCheck('typecheck', false, typecheckLine);
    }
    const checkLine = targets.get('check');
    if (!hasLint && !hasTypecheck && checkLine !== undefined) {
      makeCheck('check', false, checkLine);
    }
    const testLine = targets.get('test');
    if (!hasUnitTest && testLine !== undefined) {
      hasUnitTest = true;
      const ciSource = confirmedMakeTargets.get('test');
      addItem({
        kind: 'test',
        id: 'test:unit',
        mode: 'unit',
        sourceFile: 'Makefile',
        line: testLine,
        reason: ciSource === undefined
          ? 'Makefile target test.'
          : `Makefile target test, also run by ${basename(ciSource)}.`,
        tier: 'auto',
        executes: true,
        value: { command: 'make test' },
      });
    }
    const buildLine = targets.get('build');
    if (!hasBuild && buildLine !== undefined && confirmedMakeTargets.has('build')) {
      hasBuild = true;
      makeCheck('build', true, buildLine);
    }
  }

  const seenCiCommands = new Set<string>();
  const seenCiSlugs = new Set<string>();
  for (const entry of rawWorkflowCandidates) {
    if (seenCiCommands.has(entry.command)) continue;
    seenCiCommands.add(entry.command);
    const slug = uniqueSlug(slugify(entry.command, 32), seenCiSlugs);
    const checkId = `ci-${slug}`;
    addItem({
      kind: 'check',
      id: `check:${checkId}`,
      sourceFile: entry.sourceFile,
      line: entry.line,
      reason: `CI workflow command in ${basename(entry.sourceFile)} with no backing script.`,
      tier: 'review',
      executes: true,
      value: {
        id: checkId,
        command: entry.command,
        parser: 'exit-code',
        ratchetMode: 'baseline-fingerprint',
      },
    });
  }

  for (const entry of scanPrTemplates(rootReal, warnings, rootEntryNames)) {
    addItem({
      kind: 'review-criterion',
      id: `review-criterion:${entry.rule.id}`,
      sourceFile: entry.sourceFile,
      line: entry.line,
      reason: `PR template checklist item from ${entry.sourceFile}:${entry.line}.`,
      tier: 'auto',
      executes: false,
      value: entry.rule,
    });
  }

  const workflowsDir = resolveSafeRepoPath(rootReal, '.github/workflows', warnings, rootEntryNames);
  if (workflowsDir?.isDir) {
    const rule: ProtectedPathRule = {
      id: 'ci-workflows',
      pattern: '.github/workflows',
      matchMode: 'prefix',
      reason: 'CI definitions change what every later change is checked against.',
      suggestedCommand: 'svega pack show-active',
      enforce: 'default',
    };
    addItem({
      kind: 'protected-path',
      id: 'protected-path:ci-workflows',
      sourceFile: '.github/workflows',
      reason: rule.reason,
      tier: 'auto',
      executes: false,
      value: rule,
    });
  }

  for (const candidate of ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS'] as const) {
    const info = resolveSafeRepoPath(rootReal, candidate, warnings, rootEntryNames);
    if (info?.isFile) {
      const rule: ProtectedPathRule = {
        id: 'codeowners',
        pattern: candidate,
        matchMode: 'exact',
        reason: 'Ownership rules decide who reviews; change them deliberately.',
        suggestedCommand: 'svega pack show-active',
        enforce: 'default',
      };
      addItem({
        kind: 'protected-path',
        id: 'protected-path:codeowners',
        sourceFile: candidate,
        reason: rule.reason,
        tier: 'auto',
        executes: false,
        value: rule,
      });
      break;
    }
  }

  for (const migrationDir of ['migrations', 'db/migrations', 'prisma/migrations'] as const) {
    const info = resolveSafeRepoPath(rootReal, migrationDir, warnings, rootEntryNames);
    if (!info?.isDir) continue;
    const key = migrationDir === 'migrations' ? 'migrations' : migrationDir.replaceAll('/', '-');
    const rule: ProtectedPathRule = {
      id: key,
      pattern: migrationDir,
      matchMode: 'prefix',
      reason: 'Applied migrations are append-only.',
      suggestedCommand: 'svega pack show-active',
      enforce: 'default',
    };
    addItem({
      kind: 'protected-path',
      id: `protected-path:${key}`,
      sourceFile: migrationDir,
      reason: 'Blocks every write under it, including new migrations.',
      tier: 'review',
      executes: false,
      value: rule,
    });
  }

  const dependencies = new Set<string>(
    pkg === undefined
      ? []
      : ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
        .flatMap((field) => {
          const section = pkg[field];
          return isRecord(section) ? Object.keys(section) : [];
        }),
  );
  const playwrightConfig = playwrightConfigs.find((name) => resolveSafeRepoPath(rootReal, name, warnings, rootEntryNames)?.isFile);
  const detectedTargets: VerifyTargetKind[] = [];

  const hasWebDep = [...WEB_DEPENDENCIES].some((dep) => dependencies.has(dep));
  const hasWebTarget = ((scripts.dev !== undefined || scripts.start !== undefined) && hasWebDep) || playwrightConfig !== undefined;
  if (hasWebTarget) {
    detectedTargets.push('web');
    const startCommand = scripts.dev !== undefined ? `${pm} run dev` : scripts.start !== undefined ? `${pm} run start` : undefined;
    const target: VerifyTarget = {
      kind: 'web',
      ...(startCommand === undefined ? {} : { startCommand }),
      checkInstructions: 'GET /',
    };
    addItem({
      kind: 'verify-surface',
      id: 'verify-surface:web',
      sourceFile: playwrightConfig ?? 'package.json',
      reason: playwrightConfig !== undefined
        ? `Web verification target detected via ${playwrightConfig}.`
        : 'Web verification target detected from package.json dependencies and scripts.',
      tier: 'auto',
      executes: true,
      value: target,
      ...(playwrightConfig === undefined ? {} : { verifyConfig: resolve(rootReal, playwrightConfig) }),
    });
  }

  const hasApiDep = [...API_DEPENDENCIES].some((dep) => dependencies.has(dep));
  if (!hasWebTarget && (scripts.start !== undefined || scripts.dev !== undefined) && hasApiDep) {
    detectedTargets.push('api');
    const startCommand = scripts.start !== undefined ? `${pm} run start` : `${pm} run dev`;
    const target: VerifyTarget = { kind: 'api', startCommand, checkInstructions: 'GET /' };
    addItem({
      kind: 'verify-surface',
      id: 'verify-surface:api',
      sourceFile: 'package.json',
      reason: 'API verification target detected from package.json dependencies and scripts.',
      tier: 'review',
      executes: true,
      value: target,
    });
  }

  const binPath = pkg === undefined ? undefined : firstBinPath(pkg.bin);
  if (binPath !== undefined) {
    if (!isSafeRelativeBinPath(rootReal, binPath)) {
      warnings.push(`Skipped package.json bin entry "${binPath}": unsafe relative path.`);
    } else {
      detectedTargets.push('cli');
      const target: VerifyTarget = {
        kind: 'cli',
        startCommand: `node ./${binPath}`,
        checkInstructions: `node ./${binPath} --help`,
      };
      addItem({
        kind: 'verify-surface',
        id: 'verify-surface:cli',
        sourceFile: 'package.json',
        reason: `CLI verification target detected from package.json bin (${binPath}).`,
        tier: 'auto',
        executes: true,
        value: target,
      });
    }
  }

  const hasLibraryEntry = pkg !== undefined
    && (pkg.main !== undefined || pkg.module !== undefined || pkg.exports !== undefined || pkg.types !== undefined);
  if (detectedTargets.length === 0 && hasLibraryEntry) {
    detectedTargets.push('library');
    const target: VerifyTarget = { kind: 'library', checkInstructions: `${pm} test` };
    addItem({
      kind: 'verify-surface',
      id: 'verify-surface:library',
      sourceFile: 'package.json',
      reason: 'Library verification target detected from package.json entry points.',
      tier: 'auto',
      executes: true,
      value: target,
    });
  }

  if (
    detectedTargets.length > 0
    && (rootEntryNames.has('.claude') || rootEntryNames.has('.agents') || rootEntryNames.has('.cursor'))
  ) {
    const repoSkills = discoverRepoSkills(rootReal, rootEntries, true);
    for (const kind of detectedTargets) {
      const skillName = `verify-${kind}`;
      const found = repoSkills.find((entry) => entry.name === skillName);
      if (found === undefined) continue;
      const skillDef: SkillExtensionDefinition = {
        id: skillName,
        path: found.path,
        stage: 'any',
        description: `Verification skill for the ${kind} target`,
      };
      addItem({
        kind: 'skill',
        id: `skill:${skillName}`,
        sourceFile: found.path,
        reason: `Repository skill ${found.path} matches the ${kind} verify target.`,
        tier: 'review',
        executes: false,
        value: skillDef,
      });
    }
  }

  for (const mistakeClass of input.mined ?? []) {
    addItem({
      kind: 'mined-rule',
      id: `mined-rule:${mistakeClass.id}`,
      sourceFile: 'git-history',
      reason: mistakeClass.suggestedRule.summary,
      tier: 'review',
      executes: mistakeClass.suggestedRule.kind === 'structured-check',
      value: mistakeClass,
    });
  }

  const modelCatalog = discoverModelCatalog({
    worktreeRoot: rootReal,
    worktreeRootIsReal: true,
    rootEntryNames,
    rootDirents: rootEntries,
    repositoryModelDirs: input.existing?.repositoryModelDirs ?? [],
    packFormalDirs: input.packFormalDirs ?? [],
    includeBroadRepoScan: true,
  });

  if (modelCatalog.truncated) {
    warnings.push(
      `Model inventory incomplete (stopped at ${modelCatalog.truncatedAt ?? 'scan limit'}).`,
    );
  }

  const seenModelDirSlugs = new Set<string>();
  for (const modelRoot of modelCatalog.roots) {
    if (
      modelRoot.origin.source !== 'repository'
      || !modelRoot.exists
      || modelRoot.relativeRoot === undefined
      || modelRoot.relativeRoot === 'formal'
    ) {
      continue;
    }
    const slug = uniqueSlug(slugify(modelRoot.relativeRoot), seenModelDirSlugs);
    addItem({
      kind: 'model-dir',
      id: `model-dir:${slug}`,
      sourceFile: modelRoot.relativeRoot,
      reason: 'Include nondefault Quint model root in repositoryModelDirs.',
      tier: 'review',
      executes: false,
      value: modelRoot.relativeRoot,
    });
  }

  const hasModelInventory = modelCatalog.entries.length > 0
    || modelCatalog.roots.length > 0
    || modelCatalog.diagnostics.length > 0
    || modelCatalog.truncated;
  const models: FormalModelCatalog | undefined = hasModelInventory ? modelCatalog : undefined;
  const modelHints: readonly FormalModelHint[] | undefined = input.modelHints
    ? scanModelHints(rootReal, modelCatalog)
    : undefined;

  const instructionCandidates = scanInstructionCandidates(rootReal, warnings, rootEntries, rootEntryNames);

  items.sort((a, b) => {
    const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    return kindDiff !== 0 ? kindDiff : a.id.localeCompare(b.id);
  });

  return {
    version: 1,
    packId,
    repo: {
      ...(input.repo.org === undefined ? {} : { org: input.repo.org }),
      name: input.repo.name,
      matchRepos,
    },
    ...(packageManager === undefined ? {} : { packageManager }),
    items,
    instructionCandidates,
    warnings,
    ...(models === undefined ? {} : { models }),
    ...(modelHints === undefined ? {} : { modelHints }),
  };
}

function selectProposalItems(proposal: BootstrapProposal, selection: BootstrapSelection): readonly ProposalItem[] {
  const validIds = new Set(proposal.items.map((item) => item.id));
  const unknown = [...selection.include, ...selection.exclude].filter((id) => !validIds.has(id));
  if (unknown.length > 0) {
    const available = proposal.items.map((item) => item.id).join(', ') || '(none)';
    throw new Error(`Unknown proposal ID(s): ${unknown.join(', ')}. Valid IDs: ${available}`);
  }
  const includeSet = new Set(selection.include);
  const excludeSet = new Set(selection.exclude);
  return proposal.items.filter((item) => {
    if (item.disposition === 'covered-by-builtin' || item.disposition === 'kept') return false;
    if (excludeSet.has(item.id)) return false;
    return (item.tier === 'auto' && item.disposition === 'new') || includeSet.has(item.id);
  });
}

export function buildBootstrapManifest(
  proposal: BootstrapProposal,
  selection: BootstrapSelection,
  options: {
    readonly existing?: PolicyPackManifest;
    readonly applied?: BootstrapState;
    readonly now?: string;
    readonly bootstrapVersion?: string;
  } = {},
): {
  readonly manifest: PolicyPackManifest;
  readonly state: BootstrapState;
  readonly written: readonly string[];
} {
  if (proposal.repo.matchRepos.length === 0) {
    throw new Error('Bootstrap manifest requires a non-empty match.repos selector.');
  }
  const existing = options.existing;
  if (existing !== undefined && !isExclusiveRepoBinding(existing, proposal.repo)) {
    throw new Error(
      `Existing pack ${existing.id} does not match this repository (${proposal.repo.matchRepos.join(', ')}).`,
    );
  }

  const selected = selectProposalItems(proposal, selection);
  const now = options.now ?? new Date().toISOString();
  const prevApplied = options.applied?.applied ?? {};

  if (existing !== undefined && selected.length === 0) {
    return {
      manifest: existing,
      state: {
        version: 1,
        packId: proposal.packId,
        ...(options.bootstrapVersion === undefined ? {} : { bootstrapVersion: options.bootstrapVersion }),
        applied: prevApplied,
      },
      written: [],
    };
  }

  const repoLabel = proposal.repo.org !== undefined ? `${proposal.repo.org}/${proposal.repo.name}` : proposal.repo.name;
  let manifest: PolicyPackManifest = existing === undefined
    ? {
      version: 1,
      id: proposal.packId,
      name: `${repoLabel} project policy`,
      scope: 'project',
      match: { repos: [...proposal.repo.matchRepos] },
    }
    : { ...existing };

  const newChecks: CustomCheckDefinition[] = [];
  const newTests: Record<string, TestModeSpec> = {};
  const newProtectedPaths: ProtectedPathRule[] = [];
  const newReviewCriteria: ReviewCriterion[] = [];
  const newTargets: VerifyTarget[] = [];
  let verifyConfigFromProposal: string | undefined;
  const newSkills: SkillExtensionDefinition[] = [];
  const selectedMined: MistakeClass[] = [];
  const newModelDirs: string[] = [];
  const written: string[] = [];

  for (const item of selected) {
    written.push(item.id);
    switch (item.kind) {
      case 'check':
        newChecks.push(item.value);
        break;
      case 'test':
        newTests[item.mode] = item.value;
        break;
      case 'protected-path':
        newProtectedPaths.push(item.value);
        break;
      case 'review-criterion':
        newReviewCriteria.push(item.value);
        break;
      case 'verify-surface':
        newTargets.push(item.value);
        if (item.verifyConfig !== undefined && verifyConfigFromProposal === undefined) {
          verifyConfigFromProposal = item.verifyConfig;
        }
        break;
      case 'skill':
        newSkills.push(item.value);
        break;
      case 'mined-rule':
        selectedMined.push(item.value);
        break;
      case 'model-dir':
        newModelDirs.push(item.value);
        break;
    }
  }

  if (newChecks.length > 0) {
    manifest = { ...manifest, checks: [...(manifest.checks ?? []), ...newChecks] };
  }
  if (Object.keys(newTests).length > 0) {
    manifest = { ...manifest, tests: { ...(manifest.tests ?? {}), ...newTests } };
  }
  if (newProtectedPaths.length > 0) {
    manifest = {
      ...manifest,
      guard: {
        ...(manifest.guard ?? {}),
        protectedPaths: [...(manifest.guard?.protectedPaths ?? []), ...newProtectedPaths],
      },
    };
  }
  if (newReviewCriteria.length > 0) {
    manifest = { ...manifest, reviewCriteria: [...(manifest.reviewCriteria ?? []), ...newReviewCriteria] };
  }
  if (newSkills.length > 0) {
    manifest = { ...manifest, skills: [...(manifest.skills ?? []), ...newSkills] };
  }
  if (newTargets.length > 0 || newSkills.some((skill) => skill.id.startsWith('verify-'))) {
    const existingTargets = manifest.verify?.targets ?? [];
    const combinedTargets: VerifyTarget[] = [...existingTargets, ...newTargets].map((target) => {
      const matchingSkill = newSkills.find((skill) => skill.id === `verify-${target.kind}`);
      return matchingSkill === undefined || target.skill !== undefined
        ? target
        : { ...target, skill: matchingSkill.id };
    });
    const nextVerify: VerifyPackConfig = {
      ...(manifest.verify ?? {}),
      ...(manifest.verify?.config === undefined && verifyConfigFromProposal !== undefined
        ? { config: verifyConfigFromProposal }
        : {}),
      ...(combinedTargets.length > 0 ? { targets: combinedTargets } : {}),
    };
    manifest = { ...manifest, verify: nextVerify };
  }

  if (selectedMined.length > 0) {
    manifest = applyEvolvedRulesToPack(manifest, selectedMined).manifest;
  }
  if (newModelDirs.length > 0) {
    const mergedModelDirs = [...new Set([...(manifest.repositoryModelDirs ?? []), ...newModelDirs])];
    manifest = {
      ...manifest,
      repositoryModelDirs: mergedModelDirs,
      ...(manifest.minVegaVersion === undefined || compareSemver(manifest.minVegaVersion, '0.2.0') < 0
        ? { minVegaVersion: '0.2.0' }
        : {}),
    };
  }

  const { version: _v, minVegaVersion: _mv, id: _id, name: _n, description: _d, scope: _s, extends: _e, match: _m, ...caps } = manifest;
  assertPolicyPackCapabilities(caps, 'pack', []);
  const validated = validatePolicyPack(manifest);

  const nextApplied: Record<string, { readonly appliedAt: string }> = { ...prevApplied };
  for (const id of written) {
    nextApplied[id] = { appliedAt: now };
  }

  return {
    manifest: validated,
    state: {
      version: 1,
      packId: proposal.packId,
      ...(options.bootstrapVersion === undefined ? {} : { bootstrapVersion: options.bootstrapVersion }),
      applied: nextApplied,
    },
    written,
  };
}

function markerForItem(item: ProposalItem, selectedIds: ReadonlySet<string>): string {
  if (item.disposition === 'kept') return '=';
  if (item.disposition === 'declined') return selectedIds.has(item.id) ? '+' : '-';
  if (item.disposition === 'covered-by-builtin') return '=';
  return selectedIds.has(item.id) ? '+' : '?';
}

function describeItemSummary(item: ProposalItem): string {
  switch (item.kind) {
    case 'check':
      return `${item.value.command}   ${item.reason}`;
    case 'test':
      return `${item.value.command}   ${item.reason}`;
    case 'protected-path':
      return `${item.value.pattern}   ${item.reason}`;
    case 'review-criterion':
      return `${JSON.stringify(item.value.title)}   ${item.sourceFile}${item.line === undefined ? '' : `:${item.line}`}`;
    case 'verify-surface': {
      const parts = [
        item.value.startCommand === undefined ? undefined : `startCommand: ${item.value.startCommand}`,
        item.value.checkInstructions === undefined ? undefined : `checkInstructions: ${item.value.checkInstructions}`,
        item.value.skill === undefined ? undefined : `skill: ${item.value.skill}`,
      ].filter(Boolean);
      return parts.join('   ') || item.reason;
    }
    case 'skill':
      return `${item.value.path}   ${item.reason}`;
    case 'mined-rule':
      return `${item.value.title}   ${item.reason}`;
    case 'model-dir':
      return `${item.value}   ${item.reason}`;
  }
}

export function formatBootstrapText(
  proposal: BootstrapProposal,
  selection: BootstrapSelection,
  options: {
    readonly packDir?: string;
    readonly existing?: PolicyPackManifest;
    readonly pstackEnabled?: boolean;
    readonly alreadyCoveredBy?: readonly string[];
  } = {},
): string {
  const selected = new Set(selectProposalItems(proposal, selection).map((item) => item.id));
  const repoLabel = proposal.repo.org !== undefined ? `${proposal.repo.org}/${proposal.repo.name}` : proposal.repo.name;
  const targetPath = options.packDir === undefined
    ? `~/.config/svega/packs/${proposal.packId}/svega-pack.json`
    : join(options.packDir, 'svega-pack.json');

  const lines: string[] = [
    `Proposed project pack ${proposal.packId} for ${repoLabel}`,
    `  will be written to ${targetPath}`,
  ];
  if (options.alreadyCoveredBy !== undefined && options.alreadyCoveredBy.length > 0) {
    lines.push(`  note: already covered by ${options.alreadyCoveredBy.join(', ')}`);
  }

  const formatLine = (item: ProposalItem): string => {
    const marker = markerForItem(item, selected);
    const diffNote = existingDiffersFromProposal(item, options.existing) ? ' (differs from proposal)' : '';
    const builtinNote = item.disposition === 'covered-by-builtin' ? ' (covered by built-in)' : '';
    return `  ${marker} ${item.id}   ${describeItemSummary(item)}${diffNote}${builtinNote}`;
  };

  const executables = proposal.items.filter((item) =>
    (item.kind === 'check' || item.kind === 'test') && (selected.has(item.id) || item.disposition !== 'new'),
  );
  if (executables.length > 0) {
    lines.push('', 'Will run on `svega check` once applied');
    for (const item of executables) lines.push(formatLine(item));
  }

  const guards = proposal.items.filter((item) =>
    item.kind === 'protected-path' && (selected.has(item.id) || item.disposition !== 'new'),
  );
  if (guards.length > 0) {
    lines.push('', 'Guards');
    for (const item of guards) lines.push(formatLine(item));
  }

  const criteria = proposal.items.filter((item) =>
    item.kind === 'review-criterion' && (selected.has(item.id) || item.disposition !== 'new'),
  );
  if (criteria.length > 0) {
    lines.push('', 'Review criteria (advisory)');
    for (const item of criteria) lines.push(formatLine(item));
  }

  const targets = proposal.items.filter((item) =>
    item.kind === 'verify-surface' && (selected.has(item.id) || item.disposition !== 'new'),
  );
  if (targets.length > 0) {
    lines.push('', 'Verify targets');
    for (const item of targets) lines.push(formatLine(item));
    const primary = targets[0];
    if (options.pstackEnabled && primary?.kind === 'verify-surface' && primary.value.skill === undefined) {
      const startHint = primary.value.startCommand === undefined ? '' : ` (startCommand: ${primary.value.startCommand})`;
      lines.push(`  handoff: /create-verification-skill for the ${primary.value.kind} target${startHint}`);
    }
  }

  const modelDirs = proposal.items.filter((item) =>
    item.kind === 'model-dir' && (selected.has(item.id) || item.disposition !== 'new'),
  );
  if (modelDirs.length > 0) {
    lines.push('', 'Model roots');
    for (const item of modelDirs) lines.push(formatLine(item));
  }

  if (
    proposal.models !== undefined
    && (proposal.models.entries.length > 0 || proposal.models.diagnostics.length > 0 || proposal.models.truncated)
  ) {
    lines.push('', 'Models (advisory inventory)');
    for (const entry of proposal.models.entries) {
      const sourceLabel = entry.origin.source === 'pack'
        ? `pack:${entry.origin.packId ?? 'external'}`
        : 'repository';
      const coverageLabel = entry.coveredFiles.length > 0
        ? `covers ${entry.coveredFiles.join(', ')}`
        : 'unmapped';
      const mutantLabel = entry.mutantFile === undefined ? '' : ', broken mutant detected';
      lines.push(`  ${entry.id} (${sourceLabel}, ${entry.relativeFile}) — ${coverageLabel}${mutantLabel}`);
      if (entry.manifestPath === undefined) {
        lines.push(`    next: add a property and covered paths; inspect with \`svega check-model --spec ${entry.id}\``);
      } else if (entry.incompleteReasons.length > 0) {
        lines.push(`    missing: ${entry.incompleteReasons.join(', ')}`);
      }
      for (const diag of entry.diagnostics) {
        lines.push(`    diagnostic [${diag.severity}]: ${diag.message}`);
      }
    }
    for (const diag of proposal.models.diagnostics) {
      lines.push(`  diagnostic [${diag.severity}] ${diag.path}: ${diag.message}`);
    }
    if (proposal.models.truncated) {
      lines.push(`  note: inventory incomplete (stopped at ${proposal.models.truncatedAt ?? 'scan limit'})`);
    }
  }

  if (proposal.modelHints !== undefined && proposal.modelHints.length > 0) {
    lines.push('', 'Model hints (preview only, not written to the pack)');
    for (const hint of proposal.modelHints) {
      lines.push(`  ${hint.area} (${hint.files.join(', ')})`);
      lines.push(`    signals: ${hint.signals.join('; ')}`);
      lines.push(`    question: ${hint.question}`);
    }
  }

  const reviewItems = proposal.items.filter((item) =>
    item.tier === 'review' && item.disposition === 'new' && !selected.has(item.id),
  );
  if (reviewItems.length > 0) {
    lines.push('', 'Needs your decision (add with --include <id>)');
    for (const item of reviewItems) lines.push(formatLine(item));
  }

  if (proposal.instructionCandidates.length > 0) {
    lines.push('', 'For the agent (not written to the pack)');
    for (const candidate of proposal.instructionCandidates) {
      lines.push(`  ${candidate.sourceFile}:${candidate.line}  ${candidate.text}   [${candidate.suggestedKind}]`);
    }
  }

  for (const warning of proposal.warnings) {
    lines.push(`Warning: ${warning}`);
  }

  lines.push('', 'next: svega pack generate --apply');
  return lines.join('\n');
}
