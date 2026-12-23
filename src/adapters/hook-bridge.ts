import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join, posix, resolve, win32 } from 'node:path';
import type { GuardVerdict, ResolvedPolicySet } from '../types.js';
import { evaluateBashCommand, evaluateWritePath } from '../core/guard-engine.js';
import { gitWorktreeRootSync, readRemoteOriginUrlSync } from '../core/git.js';
import { matchWorkspaceScope, type ProjectScopeConfig } from '../core/project-config.js';

export type HookHarness = 'claude' | 'codex' | 'cursor' | 'build' | 'gemini' | 'devin';
export type SessionStartHarness = 'claude' | 'codex' | 'gemini' | 'devin';

export type HookEvent = { readonly cwd?: string } & (
  | { readonly kind: 'bash'; readonly command: string }
  | { readonly kind: 'write'; readonly filePath: string; readonly additionalPaths?: readonly string[] }
);

const shellTools = new Set(['bash', 'shell', 'exec', 'exec_command', 'run_shell_command']);
const writeTools = new Set([
  'write', 'edit', 'multiedit', 'multi_edit', 'notebookedit', 'str_replace', 'replace', 'write_file',
  'edit_file', 'create_file', 'apply_patch', 'delete', 'delete_file',
]);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {};
}

function firstString(...values: readonly unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.trim().length > 0);
}

export function parseHookPayload(harness: HookHarness, rawJson: string): HookEvent | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const payload = record(raw);
  const eventName = firstString(payload.hook_event_name, payload.hookEventName);
  const cascadeShell = harness === 'claude' && eventName === 'pre_run_command';
  const cascadeWrite = harness === 'claude' && eventName === 'pre_write_code';
  const input = record(payload.tool_input ?? payload.toolInput ?? payload.tool_info);
  const tool = firstString(payload.tool_name, payload.toolName)?.toLowerCase();
  const cursorStyle = harness === 'cursor' || harness === 'build';
  const workspaceRoots: readonly unknown[] = Array.isArray(payload.workspace_roots) ? payload.workspace_roots : [];
  const toolCwd = firstString(input.workdir, input.dir_path, input.working_directory, input.cwd);
  const sessionCwd = firstString(payload.cwd, payload.workspaceRoot, workspaceRoots[0]);
  const cwd = toolCwd ?? sessionCwd;
  const location = cwd === undefined ? {} : { cwd };
  const command = firstString(input.command, input.command_line, payload.command);
  if (command !== undefined && ((tool !== undefined && shellTools.has(tool))
    || cascadeShell || (cursorStyle && eventName === 'beforeShellExecution'))) {
    return { kind: 'bash', command, ...location };
  }

  if (tool === 'apply_patch' && command !== undefined) {
    const [filePath, ...additionalPaths] = [...command.matchAll(/^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)\r?$/gm)]
      .flatMap((match) => match[1] === undefined ? [] : [match[1]]);
    if (filePath !== undefined) {
      return { kind: 'write', filePath, ...(additionalPaths.length ? { additionalPaths } : {}), ...location };
    }
  }

  const filePath = firstString(input.file_path, input.filePath, input.path, input.notebook_path,
    payload.file_path, payload.filePath, payload.path);
  if (filePath !== undefined && ((tool !== undefined && writeTools.has(tool))
    || cascadeWrite || (cursorStyle && eventName === 'beforeFileEdit'))) {
    return { kind: 'write', filePath, ...location };
  }

  return undefined;
}

export interface HookEvaluationOptions {
  readonly harness: HookHarness;
  readonly rawJson: string;
  readonly fallbackCwd?: string;
  readonly policy?: ResolvedPolicySet;
  readonly scopeConfig?: ProjectScopeConfig;
}

export type HookResult = {
  readonly stdout?: string;
  readonly stderr?: string;
} & (
  | { readonly allow: true; readonly exitCode: 0; readonly verdict: Extract<GuardVerdict, { action: 'allow' }> }
  | { readonly allow: false; readonly exitCode: 2; readonly verdict: Extract<GuardVerdict, { action: 'block' }> }
);

function gitValue(cwd: string, args: readonly string[]): string {
  if (statSync(cwd, { throwIfNoEntry: false }) === undefined) return '';
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

export function parseSessionStartCwd(rawJson: string): string | undefined {
  if (!rawJson.trim()) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  const payload = record(raw);
  const workspaceRoots: readonly unknown[] = Array.isArray(payload.workspace_roots) ? payload.workspace_roots : [];
  return firstString(payload.cwd, payload.workspaceRoot, workspaceRoots[0]);
}

export function renderSessionStart(harness: SessionStartHarness, line: string | undefined): string | undefined {
  if (line === undefined) return harness === 'gemini' ? '{}' : undefined;
  const hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: line };
  return harness === 'gemini'
    ? JSON.stringify({ hookSpecificOutput, systemMessage: line })
    : JSON.stringify({ hookSpecificOutput });
}

export function scopePolicyForHook(
  cwd: string,
  repoRoot: string,
  policy?: ResolvedPolicySet,
  config?: ProjectScopeConfig,
): ResolvedPolicySet | undefined {
  if (policy === undefined || config === undefined) return policy;
  const fastOrigin = readRemoteOriginUrlSync(repoRoot);
  const remoteUrl = fastOrigin !== undefined
    ? fastOrigin
    : (gitWorktreeRootSync(repoRoot) === '' ? '' : gitValue(cwd, ['config', '--get', 'remote.origin.url']));
  const scope = matchWorkspaceScope({ cwd, config, remoteUrl, hasOverlayFile: existsSync(join(repoRoot, '.svega.json')) });
  if (scope.managed) return policy;
  const { landing, ...rest } = policy;
  return {
    ...rest,
    blockedCommands: policy.blockedCommands.filter((rule) => rule.enforce === 'locked'),
    protectedPaths: policy.protectedPaths.filter((rule) => rule.enforce === 'locked'),
    ...(landing?.enforce === 'locked' ? { landing } : {}),
  };
}

const windowsPath = /^(?:[a-z]:[/\\]|\\\\)/i;

function resolvePath(cwd: string, path: string): string {
  if (windowsPath.test(path)) return win32.normalize(path);
  if (windowsPath.test(cwd)) return win32.resolve(cwd, path);
  const relativePath = path.replaceAll('\\', '/');
  return cwd.startsWith('/') ? posix.resolve(cwd, relativePath) : resolve(cwd, relativePath);
}

function evaluateTool(event: HookEvent | undefined, options: HookEvaluationOptions): GuardVerdict {
  if (event === undefined) return { action: 'allow' };
  const fallback = options.fallbackCwd ?? process.cwd();
  const cwd = event.cwd === undefined ? fallback : resolvePath(fallback, event.cwd);
  const needRepoRoot = event.kind === 'write' || (options.policy !== undefined && options.scopeConfig !== undefined);
  const fastTop = needRepoRoot ? gitWorktreeRootSync(cwd) : undefined;
  const topLevel = needRepoRoot
    ? (fastTop !== undefined ? (fastTop || cwd) : (gitValue(cwd, ['rev-parse', '--show-toplevel']) || cwd))
    : cwd;
  const repoRoot = windowsPath.test(cwd) || windowsPath.test(topLevel) ? win32.normalize(topLevel) : topLevel;
  const toolCwd = windowsPath.test(repoRoot) ? win32.resolve(repoRoot, cwd) : cwd;
  const policy = scopePolicyForHook(cwd, repoRoot, options.policy, options.scopeConfig);
  if (event.kind === 'bash') return evaluateBashCommand(event.command, policy);
  let firstBlock: GuardVerdict | undefined;
  for (const filePath of [event.filePath, ...event.additionalPaths ?? []]) {
    const verdict = evaluateWritePath(resolvePath(toolCwd, filePath), policy, repoRoot);
    if (verdict.action === 'allow') continue;
    if (verdict.locked) return verdict;
    firstBlock ??= verdict;
  }
  return firstBlock ?? { action: 'allow' };
}

export function renderHookVerdict(harness: HookHarness, verdict: GuardVerdict): HookResult {
  if (verdict.action === 'allow') {
    return { allow: true, exitCode: 0, verdict, ...hookOutput(harness) };
  }
  const rule = verdict.ruleId === undefined ? '' : ` ${verdict.ruleId}`;
  const origin = verdict.origin === undefined ? '' : ` (${verdict.origin.packId}, ${verdict.origin.scope})`;
  const locked = verdict.locked ? ' [locked]' : '';
  const stderr = `svega blocked${rule}${origin}${locked}: ${verdict.reason} Try ${verdict.suggestedCommand}`;
  return { allow: false, exitCode: 2, verdict, stderr, ...hookOutput(harness, stderr) };
}

export function evaluateHookEvent(options: HookEvaluationOptions): HookResult {
  const verdict = evaluateTool(parseHookPayload(options.harness, options.rawJson), options);
  return renderHookVerdict(options.harness, verdict);
}

function hookOutput(harness: HookHarness, reason?: string): Pick<HookResult, 'stdout'> {
  switch (harness) {
    case 'cursor':
      return { stdout: JSON.stringify(reason === undefined
        ? { permission: 'allow' }
        : { permission: 'deny', user_message: reason, agent_message: reason }) };
    case 'build':
    case 'gemini':
      return { stdout: JSON.stringify(reason === undefined ? {} : { decision: 'deny', reason }) };
    case 'claude':
    case 'codex':
    case 'devin':
      return {};
  }
}

type Output = ((data: string) => void) | { readonly write: (data: string) => unknown };

export interface HookBridgeCliOptions extends Omit<HookEvaluationOptions, 'harness' | 'rawJson'> {
  readonly stdin?: AsyncIterable<string | Uint8Array>;
  readonly stdout?: Output;
  readonly stderr?: Output;
}

function writeLine(output: Output, line: string | undefined): void {
  if (line === undefined) return;
  if (typeof output === 'function') output(line + '\n');
  else output.write(line + '\n');
}

export async function runHookBridgeCli(harness: HookHarness, options: HookBridgeCliOptions = {}): Promise<0 | 2> {
  const { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, ...evaluation } = options;
  const chunks: Uint8Array[] = [];
  for await (const chunk of stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  const result = evaluateHookEvent({ harness, rawJson: Buffer.concat(chunks).toString('utf8'), ...evaluation });
  writeLine(stdout, result.stdout);
  writeLine(stderr, result.stderr);
  return result.exitCode;
}
