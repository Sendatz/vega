import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runCli, type CliIO } from './cli-main.js';
import {
  buildWorkExecResult,
  envPath,
  expandNpmRunScript,
  isObjectRecord,
  isRealNodeOnPath,
  parseSimpleShellWords,
  tryRunInProcessNodeScript,
} from './cli-node.test.fixture.js';
import { withAmbientEnv } from './core/signing-env.js';
import { defaultWorkExecutor, immediateWorkExecResult, markImmediateWorkExecutor, type WorkExecResult, type WorkExecutor } from './runners/work.js';

const execFileAsync = promisify(execFile);
const cliEntrypoint = fileURLToPath(new URL('./cli.js', import.meta.url));

export function shellScript(command: string, args: readonly string[]): string | undefined {
  if (command === '/bin/sh' || command === 'sh') return args.length === 2 && args[0] === '-c' ? args[1] : undefined;
  if (!/(?:^|[\\/])cmd(?:\.exe)?$/i.test(command) || args.at(-2) !== '/c') return undefined;
  return args.at(-1)?.replace(/^"([\s\S]*)"$/, '$1');
}

export interface CliRunResult {
  readonly code: number;
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function* singleChunkStream(text: string): AsyncGenerator<string> {
  yield text;
}

function decodeShellPrintfEscapes(raw: string): string {
  return raw.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\r/g, '\r').replace(/\\\\/g, '\\');
}

function tryEvalSimpleShellProbe(
  script: string,
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): WorkExecResult | undefined {
  const trimmed = script.trim();
  if (trimmed === 'true' || trimmed === ':') return buildWorkExecResult(0, '');
  if (trimmed === 'false') return buildWorkExecResult(1, '');
  const exitMatch = /^exit(?:\s+(\d+))?$/.exec(trimmed);
  if (exitMatch !== null) return buildWorkExecResult(Number(exitMatch[1] ?? '0'), '');
  const echoSimple = /^echo\s+([A-Za-z0-9_./:-]+)$/.exec(trimmed);
  if (echoSimple !== null) return buildWorkExecResult(0, `${echoSimple[1] ?? ''}\n`);
  const printfLit = /^printf\s+"([^"$`\\]*)"$/.exec(trimmed);
  if (printfLit !== null) return buildWorkExecResult(0, decodeShellPrintfEscapes(printfLit[1] ?? ''));
  const printfEnvVar = /^printf\s+"%s"\s+"\$([A-Za-z_][A-Za-z0-9_]*)"$/.exec(trimmed);
  if (printfEnvVar !== null && printfEnvVar[1] !== undefined) {
    return buildWorkExecResult(0, String(options.env[printfEnvVar[1]] ?? ''));
  }
  const testCatEq = /^test\s+"\$\(cat\s+'([^']+)'\)"\s+=\s+([A-Za-z0-9_.-]+)$/.exec(trimmed);
  if (testCatEq !== null && testCatEq[1] !== undefined && testCatEq[2] !== undefined) {
    try {
      const val = readFileSync(testCatEq[1], 'utf8').replace(/\r?\n$/, '');
      return buildWorkExecResult(val === testCatEq[2] ? 0 : 1, '');
    } catch {
      return buildWorkExecResult(1, '');
    }
  }
  const npmRunMatch = /^npm\s+run\s+([A-Za-z0-9_:-]+)$/.exec(trimmed);
  if (npmRunMatch !== null && npmRunMatch[1] !== undefined) {
    try {
      const pkg = JSON.parse(readFileSync(join(options.cwd, 'package.json'), 'utf8')) as {
        readonly scripts?: Readonly<Record<string, unknown>>;
      };
      const sub = pkg.scripts?.[npmRunMatch[1]];
      if (typeof sub === 'string' && !/^npm\s+run\b/.test(sub.trim())) {
        return tryEvalSimpleShellProbe(sub, options);
      }
    } catch {}
  }
  const tapIfMatch = /^PATH=\/usr\/bin:\/bin\nif grep -(Eq|q) '([^']+)' ([A-Za-z0-9_./-]+); then\n  printf "([^"]+)"\n  exit 0\nelse\n  printf "([^"]+)"\n  exit 1\nfi$/.exec(script);
  if (tapIfMatch !== null) {
    const [, flag = '', pattern = '', file = '', okRaw = '', failRaw = ''] = tapIfMatch;
    let content = '';
    try {
      content = readFileSync(join(options.cwd, file), 'utf8');
    } catch {
      return buildWorkExecResult(1, decodeShellPrintfEscapes(failRaw));
    }
    const lines = content.replace(/\r?\n$/, '').split(/\r?\n/);
    const matched = flag === 'Eq'
      ? lines.some((line) => new RegExp(pattern).test(line))
      : content.includes(pattern);
    return matched
      ? buildWorkExecResult(0, decodeShellPrintfEscapes(okRaw))
      : buildWorkExecResult(1, decodeShellPrintfEscapes(failRaw));
  }
  const andTapMatch = /^(?:PATH=\/usr\/bin:\/bin;\s*)?grep -Eq "([^"]+)" ([A-Za-z0-9_./-]+) && printf "([^"]+)"$/.exec(script);
  if (andTapMatch !== null) {
    const [, pattern = '', file = '', okRaw = ''] = andTapMatch;
    let content = '';
    try {
      content = readFileSync(join(options.cwd, file), 'utf8');
    } catch {
      return buildWorkExecResult(1, '');
    }
    const lines = content.replace(/\r?\n$/, '').split(/\r?\n/);
    return lines.some((line) => new RegExp(pattern).test(line))
      ? buildWorkExecResult(0, decodeShellPrintfEscapes(okRaw))
      : buildWorkExecResult(1, '');
  }
  if (script === 'PATH=/usr/bin:/bin; v=0; grep -q "() => 1" calc.cjs && v=1; b=${BREAK:-0}; [ "$((v + b))" -eq 1 ] || { echo "AssertionError [ERR_ASSERTION]: $((v + b)) !== 1" >&2; exit 1; }') {
    let v = 0;
    try {
      if (readFileSync(join(options.cwd, 'calc.cjs'), 'utf8').includes('() => 1')) v = 1;
    } catch {}
    const b = Number(options.env.BREAK || '0');
    const sum = v + (Number.isFinite(b) ? b : 0);
    return sum === 1
      ? buildWorkExecResult(0, '')
      : buildWorkExecResult(1, '', `AssertionError [ERR_ASSERTION]: ${sum} !== 1\n`);
  }
  return undefined;
}

export const sessionWorkExecutor: WorkExecutor = markImmediateWorkExecutor((command, args, execOptions) => {
  const script = shellScript(command, args);
  if (script !== undefined) {
    const shRes = tryEvalSimpleShellProbe(script, execOptions);
    if (shRes !== undefined) return immediateWorkExecResult(shRes);
    const words = parseSimpleShellWords(expandNpmRunScript(script, execOptions.cwd));
    if (words !== undefined && words[0] !== undefined) {
      const first = words[0];
      if (first === process.execPath || ((first === 'node' || first === 'node.exe') && isRealNodeOnPath(envPath(execOptions.env)))) {
        return tryRunInProcessNodeScript(words.slice(1), execOptions, true).then((nodeRes) =>
          nodeRes !== undefined ? nodeRes : defaultWorkExecutor(command, args, execOptions));
      }
      if (
        words.length === 1
        && /^[A-Za-z0-9_.-]+$/.test(first)
        && !['true', 'false', 'exit', 'echo', 'printf', 'pwd', 'cd'].includes(first)
      ) {
        const existsOnPath = (execOptions.env.PATH ?? '').split(delimiter).some((dir) =>
          dir !== '' && statSync(join(dir, first), { throwIfNoEntry: false }) !== undefined);
        if (!existsOnPath) {
          return immediateWorkExecResult(buildWorkExecResult(127, '', `${first}: command not found\n`));
        }
      }
    }
  }
  if (command === process.execPath || ((basename(command) === 'node' || basename(command) === 'node.exe') && isRealNodeOnPath(envPath(execOptions.env)))) {
    return tryRunInProcessNodeScript(args, execOptions, true).then((nodeRes) =>
      nodeRes !== undefined ? nodeRes : defaultWorkExecutor(command, args, execOptions));
  }
  return defaultWorkExecutor(command, args, execOptions);
});

function describeAbnormalStop(error: unknown, timeoutMs: number): string {
  if (!isObjectRecord(error)) return '';
  const { code, killed, signal } = error;
  if (typeof code === 'number' && killed !== true) return '';
  const facts = [typeof signal === 'string' ? `signal ${signal}` : 'no signal'];
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code)) facts.push(`code ${code}`);
  if (killed === true) facts.push(typeof code === 'string' ? 'killed' : `killed at the ${timeoutMs}ms deadline`);
  return `CLI subprocess stopped abnormally: ${facts.join(', ')}\n`;
}

export async function runCliInProcess(
  argv: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly input?: string;
    readonly timeoutMs?: number;
    readonly workExecutor?: WorkExecutor;
    readonly formalTypedExecutor?: CliIO['formalTypedExecutor'];
    readonly commandExecutor?: CliIO['commandExecutor'];
  } = {},
): Promise<CliRunResult> {
  if (options.env?.NODE_OPTIONS) {
    const timeoutMs = options.timeoutMs ?? 60_000;
    try {
      const subprocessPromise = execFileAsync(
        process.execPath,
        [cliEntrypoint, ...argv],
        {
          cwd: options.cwd,
          env: options.env,
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      if (options.input !== undefined && subprocessPromise.child.stdin !== null) {
        subprocessPromise.child.stdin.end(options.input);
      }
      const { stdout, stderr } = await subprocessPromise;
      return { code: 0, status: 0, stdout, stderr };
    } catch (error) {
      const code = isObjectRecord(error) && typeof error.code === 'number' ? error.code : 1;
      const stdout = isObjectRecord(error) && typeof error.stdout === 'string' ? error.stdout : '';
      const stderr = isObjectRecord(error) && typeof error.stderr === 'string' ? error.stderr : '';
      return { code, status: code, stdout, stderr: stderr === '' ? describeAbnormalStop(error, timeoutMs) : stderr };
    }
  }
  let stdout = '';
  let stderr = '';
  const execute = () => runCli(argv, {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.input === undefined ? {} : { stdin: singleChunkStream(options.input) }),
    stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
    stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
    workExecutor: options.workExecutor ?? sessionWorkExecutor,
    ...(options.formalTypedExecutor === undefined ? {} : { formalTypedExecutor: options.formalTypedExecutor }),
    ...(options.commandExecutor === undefined ? {} : { commandExecutor: options.commandExecutor }),
  });
  const code = options.env !== undefined ? await withAmbientEnv(options.env, execute) : await execute();
  return { code, status: code, stdout, stderr };
}
