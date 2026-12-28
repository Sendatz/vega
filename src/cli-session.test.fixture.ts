import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildWorkExecResult } from './cli-node.test.fixture.js';
import type { WorkExecResult } from './runners/work.js';

export function shellScript(command: string, args: readonly string[]): string | undefined {
  if (command === '/bin/sh' || command === 'sh') return args.length === 2 && args[0] === '-c' ? args[1] : undefined;
  if (!/(?:^|[\\/])cmd(?:\.exe)?$/i.test(command) || args.at(-2) !== '/c') return undefined;
  return args.at(-1)?.replace(/^"([\s\S]*)"$/, '$1');
}

function decodeShellPrintfEscapes(raw: string): string {
  return raw.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\r/g, '\r').replace(/\\\\/g, '\\');
}

export function tryEvalSimpleShellProbe(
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
