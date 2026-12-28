import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { format } from 'node:util';
import vm from 'node:vm';
import { tryExecGitSyncInProcess } from './core/git.js';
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

function transpileSimpleEsmToCommonJs(source: string): string {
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

const builtinRequire = createRequire(import.meta.url);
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

function prepareNodeScript(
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

export async function tryRunInProcessNodeScript(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  allowDirectFile = false,
): Promise<WorkExecResult | undefined> {
  const prepared = prepareNodeScript(args, options, allowDirectFile);
  if (prepared === undefined || !('filesToExecute' in prepared)) return prepared;
  const { filesToExecute, testMode, evalCode, scriptArgs } = prepared;

  let stdoutText = '';
  let stderrText = '';
  const registeredTests: { readonly name: string; readonly skip?: boolean; readonly fn: () => unknown }[] = [];
  let usedNodeTest = testMode;

  const resolveInCwd = (p: string): string => (isAbsolute(p) ? p : resolve(options.cwd, p));

  const fsBuiltin = builtinRequire('node:fs') as typeof import('node:fs');
  const fspBuiltin = builtinRequire('node:fs/promises') as typeof import('node:fs/promises');
  const cpBuiltin = builtinRequire('node:child_process') as typeof import('node:child_process');

  const scopedFs: Record<string, unknown> = { ...fsBuiltin };
  for (const fnName of ['readFileSync', 'writeFileSync', 'appendFileSync', 'existsSync', 'statSync', 'lstatSync', 'readdirSync', 'mkdirSync', 'rmSync', 'unlinkSync', 'realpathSync'] as const) {
    const orig = fsBuiltin[fnName] as (...a: unknown[]) => unknown;
    scopedFs[fnName] = (first: unknown, ...rest: unknown[]) =>
      orig(typeof first === 'string' ? resolveInCwd(first) : first, ...rest);
  }
  const scopedFsp: Record<string, unknown> = { ...fspBuiltin };
  for (const fnName of ['readFile', 'writeFile', 'appendFile', 'stat', 'lstat', 'readdir', 'mkdir', 'rm', 'unlink', 'realpath'] as const) {
    const orig = fspBuiltin[fnName] as (...a: unknown[]) => unknown;
    scopedFsp[fnName] = (first: unknown, ...rest: unknown[]) =>
      orig(typeof first === 'string' ? resolveInCwd(first) : first, ...rest);
  }
  const scopedCp = {
    ...cpBuiltin,
    execFileSync: (cmd: string, cmdArgs?: readonly string[], cpOpts?: Record<string, unknown>) => {
      if (cmd === 'git' && Array.isArray(cmdArgs)) {
        const subCwd = typeof cpOpts?.cwd === 'string' ? resolveInCwd(cpOpts.cwd) : options.cwd;
        const subEnv = (cpOpts?.env as NodeJS.ProcessEnv | undefined) ?? options.env;
        const fast = tryExecGitSyncInProcess(subCwd, cmdArgs, subEnv);
        if (fast !== undefined) {
          return cpOpts?.encoding ? fast : Buffer.from(fast, 'utf8');
        }
      }
      return cpBuiltin.execFileSync(cmd, cmdArgs as readonly string[], {
        cwd: options.cwd,
        env: options.env,
        ...(cpOpts ?? {}),
      } as Parameters<typeof cpBuiltin.execFileSync>[2]);
    },
  };

  const testFn = Object.assign(
    (name: string, fn?: () => unknown) => {
      usedNodeTest = true;
      registeredTests.push({ name: String(name), fn: fn ?? (() => undefined) });
    },
    {
      default: undefined as unknown,
      test: undefined as unknown,
      skip: (name: string) => {
        usedNodeTest = true;
        registeredTests.push({ name: String(name), skip: true, fn: () => undefined });
      },
    },
  );
  testFn.default = testFn;
  testFn.test = testFn;

  const moduleCache = new Map<string, { exports: Record<string, unknown> }>();

  const loadLocalModuleSync = (specifier: string, baseDir: string): unknown => {
    if (specifier === 'node:test' || specifier === 'test') return testFn;
    if (specifier === 'node:process' || specifier === 'process') return fakeProcess;
    if (specifier === 'node:fs' || specifier === 'fs') return scopedFs;
    if (specifier === 'node:fs/promises' || specifier === 'fs/promises') return scopedFsp;
    if (specifier === 'node:child_process' || specifier === 'child_process') return scopedCp;
    if (!specifier.startsWith('.') && !isAbsolute(specifier)) {
      return builtinRequire(specifier);
    }
    let fullPath = isAbsolute(specifier) ? specifier : resolve(baseDir, specifier);
    if (!statSync(fullPath, { throwIfNoEntry: false })?.isFile()) {
      for (const ext of ['.js', '.cjs', '.mjs', '.json']) {
        if (statSync(`${fullPath}${ext}`, { throwIfNoEntry: false })?.isFile()) {
          fullPath = `${fullPath}${ext}`;
          break;
        }
      }
    }
    const existing = moduleCache.get(fullPath);
    if (existing !== undefined) return existing.exports;
    const raw = readFileSync(fullPath, 'utf8');
    if (extname(fullPath) === '.json') {
      return JSON.parse(raw) as unknown;
    }
    const modRecord = { exports: {} as Record<string, unknown> };
    moduleCache.set(fullPath, modRecord);
    const transformed = transpileSimpleEsmToCommonJs(raw);
    const modDir = dirname(fullPath);
    const localReq = (s: string) => loadLocalModuleSync(s, modDir);
    const localImpDefault = (s: string) => {
      const m = loadLocalModuleSync(s, modDir);
      return typeof m === 'object' && m !== null && 'default' in m ? (m as { default: unknown }).default : m;
    };
    const localDynImp = async (s: string) => {
      const m = loadLocalModuleSync(s, modDir);
      return typeof m === 'object' && m !== null ? m : { default: m };
    };
    const wrapper = new vm.Script(
      `(function(exports, require, module, __filename, __dirname, __importSync, __importDefaultSync, __dynamicImport, process) {\n${transformed}\n})`,
      { filename: fullPath },
    );
    const compiled = wrapper.runInThisContext() as (
      e: Record<string, unknown>,
      r: (s: string) => unknown,
      m: { exports: Record<string, unknown> },
      fn: string,
      dn: string,
      imp: (s: string) => unknown,
      impDef: (s: string) => unknown,
      dynImp: (s: string) => Promise<unknown>,
      proc: unknown,
    ) => void;
    compiled(modRecord.exports, localReq, modRecord, fullPath, modDir, localReq, localImpDefault, localDynImp, fakeProcess);
    return modRecord.exports;
  };

  const primaryFilename = filesToExecute[0]?.filename ?? join(options.cwd, '[eval]');
  const fakeProcess = {
    ...process,
    exitCode: 0,
    cwd: () => options.cwd,
    env: { ...options.env },
    argv: evalCode !== undefined
      ? [process.execPath, ...scriptArgs]
      : [process.execPath, primaryFilename, ...scriptArgs],
    stdout: {
      write: (chunk: string | Uint8Array) => {
        stdoutText += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      },
    },
    stderr: {
      write: (chunk: string | Uint8Array) => {
        stderrText += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      },
    },
    exit: (code = 0) => {
      throw new InProcessExitSignal(Number(code));
    },
  };

  const fakeConsole = {
    log: (...a: unknown[]) => { stdoutText += `${format(...a)}\n`; },
    error: (...a: unknown[]) => { stderrText += `${format(...a)}\n`; },
    warn: (...a: unknown[]) => { stderrText += `${format(...a)}\n`; },
  };

  try {
    for (const item of filesToExecute) {
      const beforeTests = registeredTests.length;
      const scriptDir = dirname(item.filename);
      const req = (s: string) => loadLocalModuleSync(s, scriptDir);
      const impDef = (s: string) => {
        const m = loadLocalModuleSync(s, scriptDir);
        return typeof m === 'object' && m !== null && 'default' in m ? (m as { default: unknown }).default : m;
      };
      const dynImp = async (s: string) => {
        const m = loadLocalModuleSync(s, scriptDir);
        return typeof m === 'object' && m !== null ? m : { default: m };
      };
      const transformedTop = transpileSimpleEsmToCommonJs(item.source);
      const topMod = { exports: {} as Record<string, unknown> };
      const topScript = new vm.Script(
        `(async function(exports, require, module, __filename, __dirname, __importSync, __importDefaultSync, __dynamicImport, process, console) {\n${transformedTop}\n})`,
        { filename: item.filename },
      );
      const runTop = topScript.runInThisContext() as (
        e: Record<string, unknown>,
        r: (s: string) => unknown,
        m: { exports: Record<string, unknown> },
        fn: string,
        dn: string,
        imp: (s: string) => unknown,
        impD: (s: string) => unknown,
        dyn: (s: string) => Promise<unknown>,
        proc: unknown,
        con: unknown,
      ) => Promise<void>;
      await runTop(topMod.exports, req, topMod, item.filename, scriptDir, req, impDef, dynImp, fakeProcess, fakeConsole);
      if (testMode && evalCode === undefined && registeredTests.length === beforeTests) {
        registeredTests.push({ name: relative(options.cwd, item.filename), fn: () => undefined });
      }
    }
  } catch (err) {
    if (err instanceof InProcessExitSignal) {
      if (!usedNodeTest || registeredTests.length === 0) {
        return buildWorkExecResult(err.code, stdoutText, stderrText);
      }
    } else {
      const msg = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
      stderrText += `${msg}\n`;
      return buildWorkExecResult(1, stdoutText, stderrText);
    }
  }

  if (usedNodeTest) {
    const tapLines: string[] = ['TAP version 13'];
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    for (let idx = 0; idx < registeredTests.length; idx++) {
      const entry = registeredTests[idx];
      if (entry === undefined) continue;
      tapLines.push(`# Subtest: ${entry.name}`);
      if (entry.skip === true) {
        skipped += 1;
        tapLines.push(`ok ${idx + 1} - ${entry.name} # SKIP`);
        tapLines.push('  ---');
        tapLines.push('  duration_ms: 0.1');
        tapLines.push("  type: 'test'");
        tapLines.push('  ...');
        continue;
      }
      try {
        await entry.fn();
        passed += 1;
        tapLines.push(`ok ${idx + 1} - ${entry.name}`);
        tapLines.push('  ---');
        tapLines.push('  duration_ms: 0.1');
        tapLines.push("  type: 'test'");
        tapLines.push('  ...');
      } catch (err) {
        failed += 1;
        tapLines.push(`not ok ${idx + 1} - ${entry.name}`);
        tapLines.push('  ---');
        tapLines.push('  duration_ms: 0.1');
        tapLines.push("  type: 'test'");
        tapLines.push("  failureType: 'testCodeFailure'");
        const errMsg = err instanceof Error ? err.message.replace(/\r?\n/g, ' ') : String(err);
        tapLines.push(`  error: ${JSON.stringify(errMsg)}`);
        const errCode = typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
          ? err.code
          : undefined;
        const errName = err instanceof Error ? err.name : undefined;
        if (errCode !== undefined) tapLines.push(`  code: '${errCode}'`);
        if (errName !== undefined) tapLines.push(`  name: '${errName}'`);
        tapLines.push('  ...');
      }
    }
    tapLines.push(`1..${registeredTests.length}`);
    tapLines.push(`# tests ${registeredTests.length}`);
    tapLines.push('# suites 0');
    tapLines.push(`# pass ${passed}`);
    tapLines.push(`# fail ${failed}`);
    tapLines.push('# cancelled 0');
    tapLines.push(`# skipped ${skipped}`);
    tapLines.push('# todo 0');
    tapLines.push('# duration_ms 0.1');
    stdoutText += `${tapLines.join('\n')}\n`;
    return buildWorkExecResult(failed > 0 ? 1 : 0, stdoutText, stderrText);
  }

  return buildWorkExecResult(fakeProcess.exitCode, stdoutText, stderrText);
}
