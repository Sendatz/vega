import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import type { WorkExecResult } from './runners/work.js';

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export class InProcessExitSignal {
  readonly code: number;
  constructor(code: number) {
    this.code = code;
  }
}

export function buildWorkExecResult(exitCode: number, stdoutText: string, stderrText = ''): WorkExecResult {
  const outBuf = stdoutText === '' ? Buffer.alloc(0) : Buffer.from(stdoutText, 'utf8');
  const errBuf = stderrText === '' ? Buffer.alloc(0) : Buffer.from(stderrText, 'utf8');
  return {
    exitCode,
    signal: null,
    timedOut: false,
    stdout: outBuf,
    stderr: errBuf,
    stdoutDigest: createHash('sha256').update(outBuf).digest('hex'),
    stderrDigest: createHash('sha256').update(errBuf).digest('hex'),
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 0,
  };
}

export function transpileSimpleEsmToCommonJs(source: string): string {
  return source
    .replace(/(?<=^|[;\n{])\s*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+(['"][^'"]+['"])\s*;?/gm, ' const $1 = __importSync($2);')
    .replace(/(?<=^|[;\n{])\s*import\s+\{([^}]+)\}\s+from\s+(['"][^'"]+['"])\s*;?/gm, (_m, bindings: string, spec: string) => {
      const normalized = bindings.replace(/\s+as\s+/g, ': ');
      return ` const {${normalized}} = __importSync(${spec});`;
    })
    .replace(/(?<=^|[;\n{])\s*import\s+([A-Za-z_$][\w$]*)\s*,\s*\{([^}]+)\}\s+from\s+(['"][^'"]+['"])\s*;?/gm, (_m, def: string, bindings: string, spec: string) => {
      const normalized = bindings.replace(/\s+as\s+/g, ': ');
      return ` const __m_${def} = __importSync(${spec}); const ${def} = __m_${def}.default ?? __m_${def}; const {${normalized}} = __m_${def};`;
    })
    .replace(/(?<=^|[;\n{])\s*import\s+([A-Za-z_$][\w$]*)\s+from\s+(['"][^'"]+['"])\s*;?/gm, ' const $1 = __importDefaultSync($2);')
    .replace(/(?<=^|[;\n{])\s*export\s+const\s+([A-Za-z_$][\w$]*)\s*=/gm, ' const $1 = exports.$1 =')
    .replace(/(?<=^|[;\n{])\s*export\s+let\s+([A-Za-z_$][\w$]*)\s*=/gm, ' let $1 = exports.$1 =')
    .replace(/(?<=^|[;\n{])\s*export\s+function\s+([A-Za-z_$][\w$]*)\s*\(/gm, ' exports.$1 = function $1(')
    .replace(/(?<=^|[;\n{])\s*export\s+default\s+/gm, ' module.exports = ')
    .replace(/\bimport\s*\(/g, '__dynamicImport(');
}

export const builtinRequire = createRequire(import.meta.url);
const realNodeExecPath = realpathSync(process.execPath);

const nodeLauncherNames = process.platform === 'win32' ? ['node.com', 'node.exe', 'node.bat', 'node.cmd'] : ['node'];

export function envPath(env: NodeJS.ProcessEnv): string | undefined {
  return env.PATH ?? (process.platform === 'win32' ? env.Path : undefined);
}

export function isRealNodeOnPath(rawPath: string | undefined): boolean {
  if (!rawPath) return false;
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    for (const name of nodeLauncherNames) {
      const candidate = join(dir, name);
      const st = statSync(candidate, { throwIfNoEntry: false });
      if (st?.isFile() && (process.platform === 'win32' || (st.mode & 0o111) !== 0)) {
        try {
          return realpathSync(candidate) === realNodeExecPath;
        } catch {
          return false;
        }
      }
    }
  }
  return false;
}

export function expandNpmRunScript(script: string, cwd: string): string {
  const name = /^npm run ([\w:-]+)$/.exec(script)?.[1];
  if (name === undefined) return script;
  try {
    const pkg: unknown = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    const body = isObjectRecord(pkg) && isObjectRecord(pkg.scripts) ? pkg.scripts[name] : undefined;
    return typeof body === 'string' && body.startsWith('node ') ? body : script;
  } catch {
    return script;
  }
}

function discoverInProcessTestFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && /\.[cm]?js$/i.test(entry.name)) {
        const stem = entry.name.replace(/\.[cm]?js$/i, '');
        if (/(?:^test$|[._-]test$|^test-)/i.test(stem)) found.push(full);
      }
    }
  };
  walk(root, 0);
  return found.sort();
}

export function parseSimpleShellWords(script: string): string[] | undefined {
  const windows = process.platform === 'win32';
  if ((windows ? /[\0\r\n|&<>^%!]/ : /[\0\r\n|&;<>()`$\\]/).test(script)) return undefined;
  const words: string[] = [];
  let cur = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (ch === undefined) continue;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
      hasToken = true;
    } else if (ch === '"' || (ch === "'" && !windows)) {
      quote = ch;
      hasToken = true;
    } else if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        words.push(cur);
        cur = '';
        hasToken = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (quote !== null) return undefined;
  if (hasToken) words.push(cur);
  return words.length > 0 ? words : undefined;
}

export function prepareNodeScript(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  allowDirectFile = false,
) {
  if (options.env.NODE_OPTIONS && options.env.NODE_OPTIONS.trim() !== '') return undefined;
  let evalCode: string | undefined;
  let testMode = false;
  let targetFile: string | undefined;
  const extraTestFiles: string[] = [];
  const scriptArgs: string[] = [];
  let afterDashDash = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (afterDashDash) {
      if (testMode && evalCode === undefined) extraTestFiles.push(arg);
      else scriptArgs.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDashDash = true;
      continue;
    }
    if (arg === '-e' || arg === '--eval') {
      evalCode = args[++i];
      for (let j = i + 1; j < args.length; j++) {
        const tail = args[j];
        if (tail === '--' && j === i + 1) continue;
        if (tail !== undefined) scriptArgs.push(tail);
      }
      break;
    }
    if (arg === '--test') {
      testMode = true;
      continue;
    }
    if (arg === '--experimental-test-isolation=none' || arg.startsWith('--input-type=')) {
      continue;
    }
    if (arg.startsWith('--test-reporter=')) {
      if (arg !== '--test-reporter=tap') return undefined;
      continue;
    }
    if (arg.startsWith('-')) {
      return undefined;
    }
    if (targetFile === undefined) {
      targetFile = arg;
      if (!testMode) {
        for (let j = i + 1; j < args.length; j++) {
          const tail = args[j];
          if (tail !== undefined) scriptArgs.push(tail);
        }
        break;
      }
    } else if (testMode) {
      extraTestFiles.push(arg);
    }
  }

  let resolvedTestFiles: string[] = [];
  if (testMode && evalCode === undefined) {
    if (targetFile !== undefined) {
      resolvedTestFiles = [targetFile, ...extraTestFiles].map((f) => (isAbsolute(f) ? f : resolve(options.cwd, f)));
      if (!resolvedTestFiles.every((f) => statSync(f, { throwIfNoEntry: false })?.isFile() === true)) {
        return undefined;
      }
    } else {
      resolvedTestFiles = discoverInProcessTestFiles(options.cwd);
      if (resolvedTestFiles.length === 0) {
        return buildWorkExecResult(
          0,
          'TAP version 13\n1..0\n# tests 0\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 0.1\n',
        );
      }
    }
  } else {
    if (evalCode === undefined && targetFile === undefined) return undefined;
    if (evalCode === undefined && !testMode && !allowDirectFile) return undefined;
  }

  const filesToExecute: { readonly source: string; readonly filename: string }[] = [];
  if (evalCode !== undefined) {
    filesToExecute.push({ source: evalCode, filename: join(options.cwd, '[eval]') });
  } else if (testMode) {
    for (const file of resolvedTestFiles) {
      filesToExecute.push({ source: readFileSync(file, 'utf8'), filename: file });
    }
  } else {
    if (targetFile === undefined) return undefined;
    const filename = isAbsolute(targetFile) ? targetFile : resolve(options.cwd, targetFile);
    if (!statSync(filename, { throwIfNoEntry: false })?.isFile()) return undefined;
    filesToExecute.push({ source: readFileSync(filename, 'utf8'), filename });
  }

  for (const item of filesToExecute) {
    if (/\b(?:setInterval|setTimeout|worker_threads|spawn|spawnSync|fork|Atomics|SharedArrayBuffer)\b|process\.kill\b/.test(item.source)) {
      return undefined;
    }
  }

  return { filesToExecute, testMode, evalCode, scriptArgs };
}
