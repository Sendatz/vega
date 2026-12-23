import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { isAbsentFromSystemPathDir } from './path-lookup.js';

export type AgentHarness = 'claude' | 'codex' | 'opencode' | 'cursor' | 'build' | 'gemini' | 'devin';
export type AgentEffort = 'low' | 'medium' | 'high' | 'xhigh';
export type CostTier = 'low' | 'medium' | 'high';

export interface AgentTarget {
  readonly id: string;
  readonly harness: AgentHarness;
  readonly model?: string;
  readonly effort?: AgentEffort;
  readonly costTier?: CostTier;
}

export interface WeightedTarget {
  readonly target: string;
  readonly weight: number;
}

export type RoutingStrategy =
  | { readonly kind: 'fixed'; readonly target?: string }
  | { readonly kind: 'by-role'; readonly roles: Readonly<Record<string, string>>; readonly fallback: string }
  | { readonly kind: 'per-task'; readonly tasks: Readonly<Record<string, string>>; readonly fallback: string }
  | {
    readonly kind: 'ratio';
    readonly targets: readonly WeightedTarget[];
    readonly algorithm?: 'smooth-round-robin' | 'seeded-hash';
    readonly seed?: string;
  };

export interface EscalationPolicy {
  readonly afterFailures: number;
  readonly target: string;
}

export interface AgentRoutingConfig {
  readonly version: 1;
  readonly targets: readonly AgentTarget[];
  readonly strategy: RoutingStrategy;
  readonly escalation?: EscalationPolicy;
}

export interface AgentJobSpec {
  readonly id: string;
  readonly role: string;
  readonly prompt?: string;
  readonly cwd?: string;
  readonly worktree?: string;
  readonly ownedPaths?: readonly string[];
  readonly dependsOn?: readonly string[];
  readonly features?: readonly string[];
  readonly resources?: readonly string[];
}

export interface ResolvedAgentAssignment {
  readonly job: AgentJobSpec;
  readonly target: AgentTarget;
}

export interface RoutingOverrides {
  readonly target?: string;
  readonly byJob?: Readonly<Record<string, string>>;
  readonly failedAttempts?: Readonly<Record<string, number>>;
}

export interface HarnessCommandSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly stdin?: string;
}

const harnessBinaries: Readonly<Record<AgentHarness, string>> = {
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  cursor: 'cursor-agent',
  build: 'grok',
  gemini: 'gemini',
  devin: 'devin',
};

export function isAgentHarness(value: unknown): value is AgentHarness {
  return typeof value === 'string' && Object.hasOwn(harnessBinaries, value);
}

export function isAgentEffort(value: unknown): value is AgentEffort {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh';
}

export function defaultAgentConfigPath(homeDir = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homeDir, '.config'), 'svega', 'agents.json');
}

export function buildHarnessCommand(
  target: AgentTarget,
  prompt: string,
  cwd: string,
  { unsafeAutoApprove = false }: { readonly unsafeAutoApprove?: boolean } = {},
): HarnessCommandSpec {
  const { harness, model, effort } = target;
  const command = harnessBinaries[harness];
  const modelArgs = model ? ['--model', model] : [];
  const effortArgs = effort ? ['--effort', effort] : [];
  const positionalPrompt = ['--', prompt];
  let args: string[];
  switch (harness) {
    case 'codex':
      return {
        command, cwd, stdin: prompt,
        args: [
          'exec', '-C', cwd, ...modelArgs,
          ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
          ...(unsafeAutoApprove ? ['--dangerously-bypass-approvals-and-sandbox'] : ['--sandbox', 'workspace-write']),
        ],
      };
    case 'claude':
      return {
        command, cwd, stdin: prompt,
        args: [
          '-p', ...modelArgs, ...effortArgs,
          ...(unsafeAutoApprove ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'acceptEdits']),
        ],
      };
    case 'opencode':
      args = [
        'run', ...(model && effort ? ['--model', `${model}#${effort}`] : modelArgs),
        ...(unsafeAutoApprove ? ['--auto'] : []), ...positionalPrompt,
      ];
      break;
    case 'cursor':
      args = ['--print', '--workspace', cwd, ...modelArgs, ...(unsafeAutoApprove ? ['--force'] : []), ...positionalPrompt];
      break;
    case 'build':
      args = [
        '--cwd', cwd, ...modelArgs, ...effortArgs, ...(unsafeAutoApprove ? ['--always-approve'] : []),
        `--single=${prompt}`,
      ];
      break;
    case 'gemini':
      args = [...modelArgs, '--approval-mode', unsafeAutoApprove ? 'yolo' : 'auto_edit', `--prompt=${prompt}`];
      break;
    case 'devin':
      args = [
        '-p', ...modelArgs,
        '--permission-mode', unsafeAutoApprove ? 'dangerous' : 'accept-edits',
        ...positionalPrompt,
      ];
      break;
  }
  return { command, args, cwd };
}

function fileIdentity(file: string): string {
  try {
    const { dev, ino } = statSync(file, { bigint: true });
    return `file:${dev}:${ino}`;
  } catch {
    return `path:${file}`;
  }
}

export function resolveExecutable(
  command: string, env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const windows = process.platform === 'win32';
  const searchPath = env.PATH ?? (windows ? env.Path : undefined) ?? '';
  const suffixes = windows && !extname(command)
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => /^\.[\w-]+$/.test(ext))
    : [''];
  const explicitPath = /[/\\]/.test(command);
  const search = explicitPath
    ? [resolve(command)]
    : searchPath.split(windows ? ';' : delimiter).filter(Boolean)
      .map((dir) => resolve(windows ? dir.replace(/^"(.*)"$/, '$1') : dir, command));
  for (const base of search) {
    for (const suffix of suffixes) {
      const file = base + suffix;
      if (!explicitPath && isAbsentFromSystemPathDir(dirname(file), basename(file))) continue;
      try {
        accessSync(file, windows ? constants.F_OK : constants.X_OK);
        if (statSync(file).isFile()) return file;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

export function resolveHarnessBinary(harness: AgentHarness, env?: NodeJS.ProcessEnv): string | undefined {
  return resolveExecutable(harnessBinaries[harness], env);
}

export interface CommandLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments?: true;
}

export function resolveShellCommandLaunch(
  command: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env,
): CommandLaunch {
  if (platform !== 'win32') return { command: '/bin/sh', args: ['-c', command] };
  return {
    command: env.ComSpec || env.COMSPEC || process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', '"' + command + '"'],
    windowsVerbatimArguments: true,
  };
}

function quoteBatchArgument(arg: string): string {
  if (/[\x00-\x1f"%!^&|<>()]/u.test(arg)) {
    throw new Error('Windows batch argument contains shell control characters');
  }
  let end = arg.length;
  while (end > 0 && arg[end - 1] === '\\') end--;
  return '"' + arg + arg.slice(end) + '"';
}

export function resolveCommandLaunch(
  command: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env, cwd = process.cwd(),
): CommandLaunch {
  if (process.platform !== 'win32') return { command, args };
  const file = resolveExecutable(/[/\\]/.test(command) ? resolve(cwd, command) : command, env);
  if (file === undefined) return { command, args };
  if (!/\.(?:cmd|bat)$/i.test(file)) return { command: file, args };
  const directory = dirname(file);
  const shim = readFileSync(file, 'utf8');
  const entry = /"%_prog%"[ \t]+"%dp0%\\([^"%\r\n]+)"[ \t]+%\*[ \t]*$/im.exec(shim)?.[1];
  if (entry !== undefined && /^[ \t]*SET "_prog=node"[ \t]*$/im.test(shim)) {
    return {
      command: resolveExecutable(join(directory, 'node.exe'), env) ?? process.execPath,
      args: [resolve(directory, entry.replaceAll('\\', sep)), ...args],
    };
  }
  const interpreter = env.ComSpec ?? env.COMSPEC ?? process.env.ComSpec;
  if (interpreter === undefined || !isAbsolute(interpreter)) throw new Error('Windows batch launch requires an absolute ComSpec');
  if (/[\x00-\x1f"%]/u.test(file)) throw new Error('Unsafe Windows batch file path');
  const commandLine = ['"' + file + '"', ...args.map(quoteBatchArgument)].join(' ');
  return {
    command: interpreter, args: ['/d', '/s', '/v:off', '/c', '"' + commandLine + '"'],
    windowsVerbatimArguments: true,
  };
}

export function createAutoAgentRoutingConfig(
  detectedHarnesses: readonly AgentHarness[],
  { resolveBinary = resolveHarnessBinary }: {
    readonly resolveBinary?: (harness: AgentHarness) => string | null | undefined;
  } = {},
): AgentRoutingConfig {
  const targets = [...new Set(detectedHarnesses)].map((harness) => ({ id: harness, harness }));
  const independent = new Map<string, AgentTarget>();
  for (const target of targets) {
    const file = resolveBinary(target.harness);
    const identity = file ? fileIdentity(file) : `harness:${target.harness}`;
    if (!independent.has(identity)) independent.set(identity, target);
  }
  const [builder, verifier] = independent.values();
  const strategy: RoutingStrategy = builder && verifier
    ? { kind: 'by-role', roles: { implement: builder.id, review: verifier.id }, fallback: builder.id }
    : { kind: 'fixed' };
  return { version: 1, targets, strategy };
}

export function parseRatioSpec(spec: string): WeightedTarget[] {
  const targets = spec.split(',').map((part) => {
    const match = /^([^\s:=,]+)\s*[:=]\s*(\d+)$/.exec(part.trim());
    const target = match?.[1];
    const weight = Number(match?.[2]);
    if (!target || !isPositiveInteger(weight)) throw new Error(`Invalid ratio entry: ${part}`);
    return { target, weight };
  });
  if (new Set(targets.map(({ target }) => target)).size !== targets.length) {
    throw new Error('Duplicate target in ratio');
  }
  return targets;
}

function smoothRoundRobin(targets: readonly WeightedTarget[]): () => string {
  const pool = targets.map(({ target, weight }) => ({ target, weight: BigInt(weight), current: 0n }));
  const total = pool.reduce((sum, item) => sum + item.weight, 0n);
  return () => {
    let winner = pool[0];
    if (!winner) throw new Error('No targets in ratio');
    for (const entry of pool) {
      entry.current += entry.weight;
      if (entry.current > winner.current) winner = entry;
    }
    winner.current -= total;
    return winner.target;
  };
}

function seededHash(targets: readonly WeightedTarget[], seed: string): (id: string) => string {
  const pool = targets.map(({ target, weight }) => ({ target, weight: BigInt(weight) }));
  const total = pool.reduce((sum, entry) => sum + entry.weight, 0n);
  return (id) => {
    if (total <= 0n) throw new Error('No targets in ratio');
    const hash = createHash('sha256').update(JSON.stringify([seed, id])).digest('hex');
    let bucket = BigInt(`0x${hash}`) % total;
    for (const entry of pool) {
      if (bucket < entry.weight) return entry.target;
      bucket -= entry.weight;
    }
    throw new Error('Invalid target weights');
  };
}

function ownValue<T>(values: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return values && Object.hasOwn(values, key) ? values[key] : undefined;
}

function strategySelector(strategy: RoutingStrategy): (job: AgentJobSpec) => string | undefined {
  switch (strategy.kind) {
    case 'fixed': return () => strategy.target;
    case 'by-role': return ({ role }) => ownValue(strategy.roles, role) ?? strategy.fallback;
    case 'per-task': return ({ id }) => ownValue(strategy.tasks, id) ?? strategy.fallback;
    case 'ratio': {
      if (strategy.algorithm !== 'seeded-hash') return smoothRoundRobin(strategy.targets);
      const select = seededHash(strategy.targets, strategy.seed ?? '');
      return ({ id }) => select(id);
    }
  }
}

export function routeJobs(
  config: AgentRoutingConfig,
  jobs: readonly AgentJobSpec[],
  overrides: RoutingOverrides = {},
): ResolvedAgentAssignment[] {
  const targets = new Map(config.targets.map((target) => [target.id, target]));
  const select = strategySelector(config.strategy);
  const { escalation } = config;
  return jobs.map((job) => {
    const failedAttempts = ownValue(overrides.failedAttempts, job.id) ?? 0;
    const escalatedTarget = escalation && failedAttempts >= escalation.afterFailures ? escalation.target : undefined;
    const id = ownValue(overrides.byJob, job.id) ?? overrides.target ?? escalatedTarget ?? select(job);
    const target = id === undefined ? config.targets[0] : targets.get(id);
    if (!target) throw new Error(`No agent target${id === undefined ? '' : ` "${id}"`} for job ${job.id}`);
    return { job, target };
  });
}

export function formatRoutingPlan(assignments: readonly ResolvedAgentAssignment[]): string {
  return assignments.map(({ job, target }) => {
    const details = [target.harness, target.model, target.effort].filter(Boolean).join(', ');
    return `${job.id} (${job.role}) → ${target.id} (${details})`;
  }).join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isTarget(value: unknown): value is AgentTarget {
  if (!isRecord(value)) return false;
  const { id, harness, model, effort, costTier } = value;
  return isText(id) && isAgentHarness(harness)
    && (model === undefined || isText(model))
    && (effort === undefined || isAgentEffort(effort))
    && (costTier === undefined || costTier === 'low' || costTier === 'medium' || costTier === 'high');
}

function isWeightedTarget(value: unknown): value is WeightedTarget {
  return isRecord(value) && isText(value.target) && isPositiveInteger(value.weight);
}

function isTargetMap(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every(isText);
}

function isStrategy(value: unknown): value is RoutingStrategy {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case 'fixed': return value.target === undefined || isText(value.target);
    case 'by-role': return isText(value.fallback) && isTargetMap(value.roles);
    case 'per-task': return isText(value.fallback) && isTargetMap(value.tasks);
    case 'ratio': {
      const { targets, algorithm, seed } = value;
      return Array.isArray(targets) && targets.length > 0 && targets.every(isWeightedTarget)
        && new Set(targets.map(({ target }) => target)).size === targets.length
        && (algorithm === undefined || algorithm === 'smooth-round-robin' || algorithm === 'seeded-hash')
        && (seed === undefined || typeof seed === 'string');
    }
    default: return false;
  }
}

function strategyTargetIds(strategy: RoutingStrategy): string[] {
  switch (strategy.kind) {
    case 'fixed': return strategy.target === undefined ? [] : [strategy.target];
    case 'by-role': return [strategy.fallback, ...Object.values(strategy.roles)];
    case 'per-task': return [strategy.fallback, ...Object.values(strategy.tasks)];
    case 'ratio': return strategy.targets.map(({ target }) => target);
  }
}

function isEscalation(value: unknown): value is EscalationPolicy {
  return isRecord(value) && isPositiveInteger(value.afterFailures) && isText(value.target);
}

function validateConfig(value: unknown): asserts value is AgentRoutingConfig {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.targets) || !value.targets.every(isTarget)
    || !isStrategy(value.strategy) || (value.escalation !== undefined && !isEscalation(value.escalation))) {
    throw new Error('Invalid agent routing configuration');
  }
  const ids = new Set(value.targets.map(({ id }) => id));
  if (ids.size !== value.targets.length) throw new Error('Duplicate agent target ID');
  const referenced = strategyTargetIds(value.strategy);
  if (value.escalation) referenced.push(value.escalation.target);
  for (const id of referenced) {
    if (!ids.has(id)) throw new Error(`Unknown agent target "${id}"`);
  }
}

export async function loadAgentRoutingConfig(path = defaultAgentConfigPath()): Promise<AgentRoutingConfig | undefined> {
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
  const config: unknown = JSON.parse(source);
  validateConfig(config);
  return config;
}

export async function saveAgentRoutingConfig(config: AgentRoutingConfig, path = defaultAgentConfigPath()): Promise<void> {
  validateConfig(config);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
