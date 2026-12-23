import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CheckSkip, GateTool, ModelReadinessSummary, PackLayer, PolicyPreset, RatchetMode, ReadinessGap, ReadinessLevel,
  ReadinessReport, StackId, TestBudgetReadinessSummary, UngatedCommand, VacuousCheck,
} from '../types.js';
import { suggestRepoExtensions } from './extensions.js';
import { isJsSyntaxFile, typecheckConfigPaths } from './typecheck-config.js';

export interface ReadinessExecutable {
  readonly kind: 'check' | 'test' | 'workflow' | 'pattern' | 'architecture';
  readonly id: string;
  readonly commands: readonly string[];
  readonly layer: PackLayer;
  readonly packId: string;
  readonly trusted: boolean;
  readonly fix?: string;
  readonly parser?: string;
  readonly ratchetMode?: RatchetMode;
}

export interface ReadinessPack {
  readonly id: string;
  readonly layer: PackLayer;
  readonly hasMatch: boolean;
  readonly lockedRules: number;
}

export interface ReadinessInput {
  readonly worktreeRoot: string;
  readonly stack: StackId;
  readonly workspaceRoots: readonly string[];
  readonly policyPreset: PolicyPreset;
  readonly executables: readonly ReadinessExecutable[];
  readonly packs: readonly ReadinessPack[];
  readonly changedFiles?: readonly string[];
  readonly models?: ModelReadinessSummary;
  readonly testBudget?: TestBudgetReadinessSummary;
}

export interface ReadinessFacts {
  readonly builtins: readonly { readonly tool: GateTool; readonly skip?: CheckSkip }[];
  readonly executables: readonly ReadinessExecutable[];
  readonly packs: readonly ReadinessPack[];
  readonly detected: readonly UngatedCommand[];
  readonly scripts: Readonly<Record<string, string>>;
  readonly models?: ModelReadinessSummary;
  readonly testBudget?: TestBudgetReadinessSummary;
}

export const SETUP_NEXT_STEP = 'svega pack generate';

export function formatReadinessLevelLabel(level: ReadinessLevel): string {
  switch (level) {
    case 'built-in-only':
      return 'Built-in checks only';
    case 'custom-configured':
      return 'Custom checks, tests or workflows configured';
    case 'shared-rules-locked':
      return 'Includes shared rules that cannot be overridden';
  }
}

export const GATE_SCRIPT_NAME = /^(lint|typecheck|type-check|tsc|format:check|fmt:check|fmt|test|check|verify|validate|vet|ci)([:._-].*)?$/;

const scriptNameBody = '(?:lint|typecheck|type-check|tsc|format:check|fmt:check|fmt|test|check|verify|validate|vet|ci)(?:[:._-]\\S*)?';
const bareScriptNameBody = '(?:lint|typecheck|type-check|tsc|format:check|fmt:check|fmt|check|verify|validate|vet)(?:[:._-]\\S*)?';

export const GATE_COMMAND_PATTERNS: readonly RegExp[] = [
  new RegExp(`^(?:npm|pnpm|yarn|bun)\\s+run\\s+${scriptNameBody}(?:\\s|$)`),
  /^(?:npm|pnpm|yarn|bun)\s+test(?:\s|$)/,
  new RegExp(`^(?:pnpm|yarn|bun)\\s+${bareScriptNameBody}(?:\\s|$)`),
  /^(?:npx|pnpm\s+exec|yarn\s+dlx|bunx)(?:\s+(?:--no-install|--yes))*\s+(?:tsc|vue-tsc|eslint|prettier|biome|oxlint|vitest|jest|playwright|depcruise|knip)(?:\s|$)/,
  new RegExp(`^make\\s+${scriptNameBody}(?:\\s|$)`),
  /^cargo\s+(?:test|clippy|fmt|check)(?:\s|$)/,
  /^(?:go\s+(?:test|vet)|golangci-lint\s+run)(?:\s|$)/,
  /^(?:(?:python3?\s+-m\s+)?(?:pytest|ruff|mypy|pyright|flake8)|(?:python3?\s+-m\s+)?black\s+--check)(?:\s|$)/,
  /^(?:flutter\s+(?:analyze|test)|dart\s+(?:analyze|format))(?:\s|$)/,
  /^(?:terraform\s+(?:fmt|validate)|tflint)(?:\s|$)/,
];

const maxWorkflowFiles = 64;
const maxWorkflowBytes = 256 * 1024;
const pmRunPattern = /^(?:npm|pnpm|yarn|bun) run (\S+)$/;
const tscCommandPattern = /^(?:(?:npx|pnpm exec|yarn dlx|bunx)\s+)?(?:tsc|vue-tsc)(?:\s|$)/;

export function normalizeCommand(command: string): string {
  const collapsed = command.trim().replace(/\s+/g, ' ');
  return collapsed.replace(/^(npm|pnpm|yarn|bun) test(?=$| )/, '$1 run test');
}

function splitSegments(command: string): readonly string[] {
  return command.split(/&&|;/).map((part) => part.trim()).filter(Boolean);
}

function stripLeadingEnvAndRunners(segment: string): string {
  let current = segment.trim();
  const envPrefix = /^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+/;
  const runnerPrefix = /^(?:uv\s+run|poetry\s+run|bundle\s+exec)\s+/;
  for (;;) {
    const withoutEnv = current.replace(envPrefix, '');
    if (withoutEnv !== current) {
      current = withoutEnv.trimStart();
      continue;
    }
    const withoutRunner = current.replace(runnerPrefix, '');
    if (withoutRunner !== current) {
      current = withoutRunner.trimStart();
      continue;
    }
    return current;
  }
}

function unquote(value: string): string {
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1);
  }
  return value;
}

export function scanWorkflowCommands(text: string, file: string): readonly UngatedCommand[] {
  const results: UngatedCommand[] = [];
  const jobCounts = new Map<string, number>();
  const prefix = file.startsWith('.github/workflows/') ? file : `.github/workflows/${file}`;
  let inJobs = false;
  let jobIndent: number | undefined;
  let currentJob: string | undefined;
  let block: { readonly indent: number; readonly lines: string[] } | undefined;

  const emitLine = (rawLine: string, job: string): void => {
    for (const rawSegment of splitSegments(rawLine)) {
      if (rawSegment.startsWith('#') || rawSegment.includes('${{')) continue;
      const cleaned = stripLeadingEnvAndRunners(rawSegment).replace(/\s+/g, ' ');
      if (!cleaned || !GATE_COMMAND_PATTERNS.some((pattern) => pattern.test(cleaned))) continue;
      const count = (jobCounts.get(job) ?? 0) + 1;
      jobCounts.set(job, count);
      results.push({
        id: count === 1 ? `ci:${job}` : `ci:${job}#${count}`,
        command: cleaned,
        from: `${prefix}#jobs.${job}`,
      });
    }
  };

  const flushBlock = (): void => {
    if (block === undefined || currentJob === undefined) {
      block = undefined;
      return;
    }
    for (const entry of block.lines) emitLine(entry, currentJob);
    block = undefined;
  };

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (block !== undefined) {
      if (trimmed === '') continue;
      if (indent > block.indent) {
        block.lines.push(trimmed);
        continue;
      }
      flushBlock();
    }
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (indent === 0) {
      if (/^jobs:\s*(?:#.*)?$/.test(line)) {
        inJobs = true;
        jobIndent = undefined;
        currentJob = undefined;
      } else if (/^[A-Za-z0-9_-]+:/.test(line)) {
        inJobs = false;
        jobIndent = undefined;
        currentJob = undefined;
      }
      continue;
    }
    if (!inJobs) continue;
    if (jobIndent === undefined) jobIndent = indent;
    if (indent < jobIndent) {
      inJobs = false;
      currentJob = undefined;
      continue;
    }
    if (indent === jobIndent) {
      const jobMatch = /^\s*([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line);
      if (jobMatch?.[1] !== undefined) currentJob = jobMatch[1];
      continue;
    }
    if (currentJob === undefined) continue;
    const runMatch = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line);
    if (runMatch === null) continue;
    const runIndent = runMatch[1]?.length ?? indent;
    const value = (runMatch[2] ?? '').trim();
    if (/^[|>][+-]?\s*(?:#.*)?$/.test(value)) {
      block = { indent: runIndent, lines: [] };
    } else if (value) {
      emitLine(unquote(value), currentJob);
    }
  }
  flushBlock();
  return results;
}

function readPackageScripts(worktreeRoot: string): Readonly<Record<string, string>> {
  const path = join(worktreeRoot, 'package.json');
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return {};
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !('scripts' in raw)) return {};
    const { scripts } = raw;
    if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) return {};
    return Object.fromEntries(
      Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
  } catch {
    return {};
  }
}

function readWorkflowCommands(worktreeRoot: string): readonly UngatedCommand[] {
  const dir = join(worktreeRoot, '.github', 'workflows');
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:yml|yaml)$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .slice(0, maxWorkflowFiles);
  const commands: UngatedCommand[] = [];
  for (const name of names) {
    const path = join(dir, name);
    const info = statSync(path, { throwIfNoEntry: false });
    if (info === undefined || !info.isFile() || info.size > maxWorkflowBytes) continue;
    commands.push(...scanWorkflowCommands(readFileSync(path, 'utf8'), name));
  }
  return commands;
}

function probeBuiltins(input: ReadinessInput): readonly { readonly tool: GateTool; readonly skip?: CheckSkip }[] {
  const { worktreeRoot, stack, workspaceRoots, policyPreset, changedFiles } = input;
  const policySkip: CheckSkip | undefined = policyPreset === 'off'
    ? { kind: 'disabled', reason: 'policy preset is off' } : undefined;
  const policyEntry = policySkip === undefined ? { tool: 'policy' as const } : { tool: 'policy' as const, skip: policySkip };
  switch (stack) {
    case 'node-ts':
    case 'nextjs':
    case 'nestjs':
    case 'mcp': {
      const hasConfig = typecheckConfigPaths(worktreeRoot, workspaceRoots, false).length > 0;
      const tscEntry = hasConfig
        ? { tool: 'tsc' as const }
        : {
          tool: 'tsc' as const,
          skip: {
            kind: 'no-input' as const,
            reason: 'no tsconfig.json or jsconfig.json at the repository or workspace roots, 0 files checked',
          },
        };
      return [tscEntry, policyEntry, { tool: 'suppression' }];
    }
    case 'vue': {
      const hasConfig = typecheckConfigPaths(worktreeRoot, workspaceRoots, true).length > 0;
      const vueEntry = hasConfig
        ? { tool: 'vue-tsc' as const }
        : {
          tool: 'vue-tsc' as const,
          skip: {
            kind: 'no-input' as const,
            reason: 'no tsconfig.app.json, tsconfig.json, or jsconfig.json at the repository or workspace roots, 0 files checked',
          },
        };
      return [vueEntry, policyEntry, { tool: 'suppression' }];
    }
    case 'flutter':
      return [{ tool: 'flutter' }, { tool: 'suppression' }];
    case 'infra':
      return [{ tool: 'terraform' }, { tool: 'suppression' }];
    case 'generic': {
      const hasJs = (changedFiles ?? []).some((file) =>
        isJsSyntaxFile(file) && (statSync(join(worktreeRoot, file), { throwIfNoEntry: false })?.isFile() ?? false));
      const jsEntry = hasJs
        ? { tool: 'js-syntax' as const }
        : {
          tool: 'js-syntax' as const,
          skip: { kind: 'no-input' as const, reason: 'no changed JS files to syntax-check' },
        };
      return [jsEntry, { tool: 'suppression' }];
    }
  }
}

export function collectReadinessFacts(input: ReadinessInput): ReadinessFacts {
  const scripts = readPackageScripts(input.worktreeRoot);
  const suggested = suggestRepoExtensions(input.worktreeRoot).workflows.map(({ id, command }): UngatedCommand => ({
    id, command, from: `package.json#scripts.${id}`,
  }));
  const seen = new Set<string>();
  const detected: UngatedCommand[] = [];
  for (const item of [...suggested, ...readWorkflowCommands(input.worktreeRoot)]) {
    const key = normalizeCommand(item.command);
    if (seen.has(key)) continue;
    seen.add(key);
    detected.push(item);
  }
  return {
    builtins: probeBuiltins(input),
    executables: input.executables,
    packs: input.packs,
    detected,
    scripts,
    ...(input.models === undefined ? {} : { models: input.models }),
    ...(input.testBudget === undefined ? {} : { testBudget: input.testBudget }),
  };
}

function buildGatedSet(executables: readonly ReadinessExecutable[], scripts: Readonly<Record<string, string>>): ReadonlySet<string> {
  const gated = new Set<string>();
  for (const executable of executables) {
    if (!executable.trusted) continue;
    for (const command of executable.commands) {
      for (const segment of splitSegments(command)) gated.add(normalizeCommand(segment));
    }
  }
  for (let depth = 0; depth < 3; depth++) {
    const additions: string[] = [];
    for (const command of gated) {
      const scriptName = pmRunPattern.exec(command)?.[1];
      if (scriptName === undefined || !Object.hasOwn(scripts, scriptName)) continue;
      const body = scripts[scriptName];
      if (body === undefined) continue;
      for (const segment of splitSegments(body)) {
        const normalized = normalizeCommand(segment);
        if (!gated.has(normalized)) additions.push(normalized);
      }
    }
    if (additions.length === 0) break;
    for (const entry of additions) gated.add(entry);
  }
  return gated;
}

function isCommandGated(
  item: UngatedCommand,
  gated: ReadonlySet<string>,
  scripts: Readonly<Record<string, string>>,
  activeTypecheck: boolean,
): boolean {
  const normalized = normalizeCommand(item.command);
  if (gated.has(normalized)) return true;
  const scriptName = pmRunPattern.exec(normalized)?.[1];
  const scriptBody = scriptName !== undefined && Object.hasOwn(scripts, scriptName) ? scripts[scriptName] : undefined;
  if (scriptBody !== undefined) {
    const segments = splitSegments(scriptBody).map(normalizeCommand);
    if (segments.length > 0 && segments.every((segment) => gated.has(segment))) return true;
  }
  if (activeTypecheck) {
    if (item.id === 'typecheck') return true;
    if (scriptBody !== undefined && tscCommandPattern.test(scriptBody.trim())) return true;
    if (tscCommandPattern.test(normalized)) return true;
  }
  return false;
}

export function evaluateReadiness(facts: ReadinessFacts): ReadinessReport {
  const gatedSet = buildGatedSet(facts.executables, facts.scripts);
  const activeTypecheck = facts.builtins.some(({ tool, skip }) => (tool === 'tsc' || tool === 'vue-tsc') && skip === undefined);
  const ungated = facts.detected.filter((item) => !isCommandGated(item, gatedSet, facts.scripts, activeTypecheck));

  const vacuous: VacuousCheck[] = [];
  for (const builtin of facts.builtins) {
    if (builtin.skip !== undefined) {
      vacuous.push({ id: builtin.tool, kind: builtin.skip.kind, reason: builtin.skip.reason });
    }
  }
  const misconfiguredIds = new Set<string>();
  for (const executable of facts.executables) {
    if (
      executable.trusted && executable.kind === 'check'
      && (executable.parser === undefined || executable.parser === 'exit-code')
      && (executable.ratchetMode === 'diff-lines' || executable.ratchetMode === 'diff-files')
    ) {
      misconfiguredIds.add(executable.id);
      vacuous.push({
        id: executable.id,
        kind: 'misconfigured',
        reason: 'exit-code findings carry no file or line, so this check cannot block a diff. Remove ratchetMode.',
      });
    }
  }

  const effective: string[] = [
    ...facts.builtins.filter(({ skip }) => skip === undefined).map(({ tool }) => tool),
    ...facts.executables
      .filter((executable) => executable.trusted && executable.kind === 'check' && !misconfiguredIds.has(executable.id))
      .map(({ id }) => id),
    ...facts.executables
      .filter((executable) => executable.trusted && executable.kind === 'test')
      .map(({ id }) => `test:${id}`),
    ...facts.executables
      .filter((executable) => executable.trusted && executable.kind === 'pattern')
      .map(({ id }) => `pattern:${id}`),
    ...facts.executables
      .filter((executable) => executable.trusted && executable.kind === 'architecture'
        && !facts.builtins.some(({ tool }) => tool === 'architecture'))
      .map(() => 'architecture'),
  ];

  const gated = facts.executables.some((executable) => executable.trusted && executable.layer !== 'core');
  const governed = gated && facts.packs.some(
    (pack) => (pack.layer === 'org' || pack.layer === 'team' || pack.layer === 'product') && pack.lockedRules > 0,
  );
  const level: ReadinessLevel = !gated ? 'built-in-only' : governed ? 'shared-rules-locked' : 'custom-configured';

  const gaps: ReadinessGap[] = [];
  const untrustedByFix = new Map<string, ReadinessExecutable[]>();
  for (const executable of facts.executables) {
    if (executable.trusted) continue;
    const fix = executable.fix ?? 'svega trust approve';
    const group = untrustedByFix.get(fix);
    if (group === undefined) untrustedByFix.set(fix, [executable]);
    else group.push(executable);
  }
  for (const [fix, items] of untrustedByFix) {
    const packIds = [...new Set(items.map(({ packId }) => packId))].join(', ');
    gaps.push({
      id: 'checks-untrusted',
      why: `${items.length} commands from ${packIds} are blocked until their source is trusted`,
      fix,
    });
  }
  if (level === 'built-in-only' && untrustedByFix.size === 0) {
    gaps.push({
      id: 'no-project-checks',
      why: 'no Policy Pack defines a check or test for this repository',
      fix: SETUP_NEXT_STEP,
    });
  }
  for (const pack of facts.packs) {
    if (pack.layer === 'project' && !pack.hasMatch) {
      gaps.push({
        id: 'unscoped-project-pack',
        why: `project pack ${pack.id} has no match and applies to every repository`,
        fix: `Add match.repos to ${pack.id}, then run: svega pack sync --update-all-checksums`,
      });
    }
  }
  for (const entry of vacuous) {
    if (entry.kind === 'disabled') continue;
    if (entry.kind === 'no-input' && entry.id === 'js-syntax') continue;
    gaps.push({
      id: 'vacuous-check',
      why: `${entry.id}: ${entry.reason}`,
      fix: entry.kind === 'misconfigured'
        ? `Remove ratchetMode from check ${entry.id}, then run: svega pack sync --update-all-checksums`
        : 'Add a tsconfig.json, or gate the typecheck command in a Policy Pack',
    });
  }
  if (level !== 'built-in-only' && ungated.length > 0) {
    gaps.push({
      id: 'ungated-commands',
      why: `${ungated.length} repository commands are not in the gate: ${ungated.slice(0, 3).map(({ command }) => command).join(', ')}`,
      fix: SETUP_NEXT_STEP,
    });
  }

  return {
    level,
    gate: { effective, vacuous, ungated },
    ...(facts.models === undefined ? {} : { models: facts.models }),
    ...(facts.testBudget === undefined ? {} : { testBudget: facts.testBudget }),
    gaps,
    ...(gaps[0] === undefined ? {} : { next: gaps[0].fix }),
  };
}

export function inspectReadiness(input: ReadinessInput): ReadinessReport {
  return evaluateReadiness(collectReadinessFacts(input));
}
