import { execFile, type ExecFileOptions } from 'node:child_process';
import { globSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { resolveCommandLaunch } from '../core/agent-router.js';
import { withoutReceiptSigningKeys } from '../core/signing-env.js';
import type { GateFinding, RawCheckOutput, StaticCheckOptions } from '../types.js';

type Executor = (command: string, args: readonly string[], cwd: string, timeoutMs?: number) => Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}>;

type ExecFileImpl = (file: string, args: readonly string[], options: ExecFileOptions & { readonly encoding: 'utf8' }) =>
  Promise<{ readonly stdout: string; readonly stderr: string }>;

export const DEFAULT_TERRAFORM_TIMEOUT_MS = 120_000;

const exec = promisify(execFile);

function isTimeout(error: Error): boolean {
  return ('killed' in error && error.killed === true) || ('code' in error && error.code === 'ETIMEDOUT')
    || ('signal' in error && error.signal === 'SIGTERM');
}

export function createTerraformExecutor(
  { execFileImpl = exec, env }: { readonly execFileImpl?: ExecFileImpl; readonly env?: NodeJS.ProcessEnv } = {},
): Executor {
  return async (command, args, cwd, timeoutMs = DEFAULT_TERRAFORM_TIMEOUT_MS) => {
    const childEnv = withoutReceiptSigningKeys({ ...(env ?? process.env) });
    delete childEnv.TF_CLI_ARGS;
    delete childEnv.TF_CLI_ARGS_fmt;
    delete childEnv.TF_CLI_ARGS_validate;
    delete childEnv.TF_LOG_PATH;
    const launch = resolveCommandLaunch(command, args, childEnv, cwd);
    try {
      const { stdout, stderr } = await execFileImpl(launch.command, launch.args, {
        cwd, env: childEnv, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, killSignal: 'SIGKILL',
        ...(launch.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
      });
      return { exitCode: 0, stdout, stderr };
    } catch (error) {
      if (error instanceof Error && isTimeout(error)) {
        throw new Error(`terraform timed out after ${timeoutMs}ms`, { cause: error });
      }
      if (error instanceof Error && 'code' in error && typeof error.code === 'number'
        && 'stdout' in error && typeof error.stdout === 'string'
        && 'stderr' in error && typeof error.stderr === 'string') {
        return { exitCode: error.code, stdout: error.stdout, stderr: error.stderr };
      }
      throw error;
    }
  };
}

function relativeFile(cwd: string, file: string): string {
  return relative(cwd, resolve(cwd, file)).split(sep).join('/') || '.';
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

interface HclToken {
  readonly text: string;
  readonly line: number;
  readonly column: number;
}

function tokenizeHcl(text: string): HclToken[] {
  const lexer = /\/\/[^\r\n]*|#[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|<<(-?)([A-Za-z_][\w-]*)[ \t]*\r?\n|"(?:\\[\s\S]|[^"\\])*"|[\p{ID_Start}_][\p{ID_Continue}-]*|[^\s]/gu;
  const tokens: HclToken[] = [];
  let line = 1;
  let lineStart = 0;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = lexer.exec(text)) !== null) {
    const gap = text.slice(cursor, match.index).split('\n');
    line += gap.length - 1;
    if (gap.length > 1) lineStart = match.index - (gap.at(-1)?.length ?? 0);
    let value = match[0];
    if (match[2] !== undefined) {
      const end = new RegExp('^' + (match[1] === '-' ? '[ \\t]*' : '') + match[2] + '[ \\t]*\\r?$', 'gm');
      end.lastIndex = lexer.lastIndex;
      const delimiter = end.exec(text);
      lexer.lastIndex = delimiter === null ? text.length : end.lastIndex;
      value = text.slice(match.index, lexer.lastIndex);
    }
    if (!value.startsWith('//') && !value.startsWith('#') && !value.startsWith('/*')) {
      tokens.push({ text: value, line, column: match.index - lineStart + 1 });
    }
    cursor = match.index;
  }
  return tokens;
}

function hclFinding(file: string, { line, column }: HclToken, ruleId: string, message: string): GateFinding {
  return { tool: 'policy', file, line, column, ruleId, message, severity: 'error' };
}

function isLiteralString(text: string): boolean {
  return text.startsWith('"') && ![...text.matchAll(/(?:\$\$|%%)\{|([$%]\{)/g)]
    .some((match) => match[1] !== undefined);
}

function auditHcl(file: string, tokens: readonly HclToken[]): GateFinding[] {
  const findings: GateFinding[] = [];
  for (const [index, token] of tokens.entries()) {
    if ((token.text.startsWith('"') || token.text.startsWith('<<')) && /\bAKIA[0-9A-Z]{16}\b/.test(token.text)) {
      findings.push(hclFinding(file, token, 'infra/no-hardcoded-aws-key', 'Use a credential provider for AWS access keys.'));
    }
    const value = tokens[index + 2];
    const next = tokens[index + 3]?.text;
    if ((token.text === 'password' || token.text === '"password"') && tokens[index + 1]?.text === '='
      && value !== undefined && isLiteralString(value.text) && (next === undefined || !/^[=!?<>&|+*/%[(.-]$/.test(next))) {
      findings.push(hclFinding(file, token, 'infra/no-hardcoded-password', 'Read passwords from a secret source.'));
    }
  }
  return findings;
}

interface S3Resource {
  readonly file: string;
  readonly token: HclToken;
  readonly type: 'aws_s3_bucket' | 'aws_s3_bucket_public_access_block';
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
}

function nesting(text: string): number {
  if (text === '{' || text === '[' || text === '(') return 1;
  if (text === '}' || text === ']' || text === ')') return -1;
  return 0;
}

function readS3Resources(file: string, tokens: readonly HclToken[]): S3Resource[] {
  const resources: S3Resource[] = [];
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (depth === 0 && token.text === 'resource' && tokens[index + 3]?.text === '{') {
      const type = tokens[index + 1]?.text.replace(/^"|"$/g, '');
      const name = tokens[index + 2]?.text.replace(/^"|"$/g, '');
      if (name !== undefined && (type === 'aws_s3_bucket' || type === 'aws_s3_bucket_public_access_block')) {
        const attributes = new Map<string, string>();
        let bodyDepth = 0;
        for (let cursor = index + 4; cursor < tokens.length; cursor++) {
          const key = tokens[cursor];
          if (key === undefined || (bodyDepth === 0 && key.text === '}')) break;
          if (bodyDepth === 0 && tokens[cursor + 1]?.text === '=') {
            const value: string[] = [];
            let expressionDepth = 0;
            let end = cursor + 2;
            for (; end < tokens.length; end++) {
              const part = tokens[end];
              if (part === undefined || (expressionDepth === 0
                && (part.text === '}' || (value.length > 0 && part.line > (tokens[end - 1]?.line ?? key.line))))) break;
              expressionDepth += nesting(part.text);
              value.push(part.text);
            }
            attributes.set(key.text, value.join(''));
            cursor = end - 1;
          } else bodyDepth += nesting(key.text);
        }
        resources.push({ file, token, type, name, attributes });
      }
    }
    depth += nesting(token.text);
  }
  return resources;
}

function auditS3(resources: readonly S3Resource[]): GateFinding[] {
  const publicAccessFlags = ['block_public_acls', 'block_public_policy', 'ignore_public_acls', 'restrict_public_buckets'];
  const blocks = resources.filter(({ type, attributes }) => type === 'aws_s3_bucket_public_access_block'
    && publicAccessFlags.every((flag) => attributes.get(flag) === 'true') && attributes.get('count') !== '0');
  return resources.filter((bucket) => {
    if (bucket.type !== 'aws_s3_bucket') return false;
    const name = bucket.attributes.get('bucket');
    const reference = 'aws_s3_bucket.' + bucket.name;
    return !blocks.some((block) => {
      const target = block.attributes.get('bucket');
      return dirname(block.file) === dirname(bucket.file) && target !== undefined
        && (target === reference + '.id' || target === reference + '.bucket'
          || (target === name && isLiteralString(target)));
    });
  }).map(({ file, token, name }) => hclFinding(file, token, 'infra/s3-public-access-block',
    'Set all public access restrictions for S3 bucket resource ' + name + '.'));
}

async function terraformPolicy({ profile, policy }: StaticCheckOptions): Promise<RawCheckOutput> {
  const start = Date.now();
  const findings: GateFinding[] = [];
  const result = { tool: 'policy', command: 'svega Terraform policy audit', mode: 'baseline-fingerprint', findings } as const;
  if ((policy?.policyPreset ?? profile.policyPreset) === 'off') return { ...result, durationMs: 0 };
  const root = resolve(profile.worktreeRoot);
  try {
    const canonicalRoot = await realpath(root);
    const resources: S3Resource[] = [];
    for (const file of globSync('**/*.{tf,tfvars}', {
      cwd: root, exclude: (path) => ['.git', '.terraform', 'node_modules'].includes(path.split(sep).at(-1) ?? ''),
    }).sort()) {
      const path = resolve(root, file);
      try {
        if (!(await lstat(path)).isFile() || !isInside(canonicalRoot, await realpath(path))) continue;
        const tokens = tokenizeHcl(await readFile(path, 'utf8'));
        const source = file.split(sep).join('/');
        findings.push(...auditHcl(source, tokens));
        if (file.endsWith('.tf')) resources.push(...readS3Resources(source, tokens));
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    findings.push(...auditS3(resources));
    return { ...result, durationMs: Date.now() - start };
  } catch (error) {
    return { ...result, durationMs: Date.now() - start, error: error instanceof Error ? error.message : String(error) };
  }
}

function parseFormat(stdout: string, cwd: string): GateFinding[] {
  return stdout.trim().split(/\r?\n/)
    .filter((file) => /\.(?:tf|tfvars|tftest\.hcl|tfmock\.hcl|tfquery\.hcl)$/.test(file))
    .map((file) => ({
      tool: 'terraform', ruleId: 'fmt', file: relativeFile(cwd, file), line: 1, severity: 'error',
      message: 'Terraform formatting differs. Run terraform fmt on this file.',
    }));
}

function parseValidation(stdout: string, cwd: string): GateFinding[] {
  const data: unknown = JSON.parse(stdout);
  if (typeof data !== 'object' || data === null || !('valid' in data) || typeof data.valid !== 'boolean'
    || !('diagnostics' in data) || !Array.isArray(data.diagnostics)) {
    throw new Error('Invalid Terraform validation report.');
  }
  const diagnostics: unknown[] = data.diagnostics;
  return diagnostics.map((diagnostic): GateFinding => {
    if (typeof diagnostic !== 'object' || diagnostic === null
      || !('severity' in diagnostic) || (diagnostic.severity !== 'error' && diagnostic.severity !== 'warning')
      || !('summary' in diagnostic) || typeof diagnostic.summary !== 'string') {
      throw new Error('Invalid Terraform validation diagnostic.');
    }
    const range = 'range' in diagnostic ? diagnostic.range : undefined;
    const file = typeof range === 'object' && range !== null && 'filename' in range && typeof range.filename === 'string'
      ? relativeFile(cwd, range.filename) : '.';
    const start = typeof range === 'object' && range !== null && 'start' in range ? range.start : undefined;
    const line = typeof start === 'object' && start !== null && 'line' in start && typeof start.line === 'number'
      ? start.line : 1;
    const column = typeof start === 'object' && start !== null && 'column' in start && typeof start.column === 'number'
      ? start.column : undefined;
    const message = 'detail' in diagnostic && typeof diagnostic.detail === 'string' && diagnostic.detail.trim()
      ? diagnostic.summary + ': ' + diagnostic.detail : diagnostic.summary;
    return { tool: 'terraform', ruleId: 'validate', file, line, severity: diagnostic.severity === 'error' ? 'error' : 'warn',
      message, ...(column === undefined ? {} : { column }) };
  });
}

export async function runTerraformStaticChecks(
  options: StaticCheckOptions,
  { executor = createTerraformExecutor(), timeoutMs }: { readonly executor?: Executor; readonly timeoutMs?: number } = {},
): Promise<readonly RawCheckOutput[]> {
  const { profile } = options;
  const policy = await terraformPolicy(options);
  const outputs: RawCheckOutput[] = [];
  const commands = [
    { args: ['fmt', '-check', '-recursive'], mode: 'diff-files', parse: parseFormat, findingsExit: 3 },
    { args: ['validate', '-json'], mode: 'baseline-fingerprint', parse: parseValidation, findingsExit: 1 },
  ] satisfies readonly { args: readonly string[]; mode: RawCheckOutput['mode']; parse: typeof parseFormat; findingsExit: number }[];
  for (const { args, mode, parse, findingsExit } of commands) {
    const start = Date.now();
    const command = ['terraform', ...args].join(' ');
    const cwd = profile.worktreeRoot;
    try {
      const { exitCode, stdout, stderr } = await executor('terraform', args, cwd, timeoutMs);
      let findings: GateFinding[] = [];
      let parseError: string | undefined;
      if (exitCode === 0 || exitCode === findingsExit) {
        try {
          findings = parse(stdout, cwd);
        } catch {
          parseError = stderr.trim() || stdout.trim() || 'Terraform returned an invalid validation report.';
        }
      }
      const error = parseError ?? (exitCode !== 0 && findings.length === 0
        ? (stderr.trim() || stdout.trim() || 'Terraform exited with code ' + exitCode)
        : undefined);
      outputs.push({ tool: 'terraform', mode, command, durationMs: Date.now() - start, findings,
        ...(error === undefined ? {} : { error }) });
    } catch (error) {
      if (isMissing(error)) break;
      outputs.push({ tool: 'terraform', mode, command, durationMs: Date.now() - start, findings: [],
        error: error instanceof Error ? error.message : String(error) });
    }
  }
  return [...outputs, policy];
}
