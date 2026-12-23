import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format, promisify } from 'node:util';
import vm from 'node:vm';
import { tryRunInstalledFakeGhInProcess } from './cli-landing.test.fixture.js';
import { runCli, type CliIO } from './cli-main.js';
import { copyTemplateDirSync } from './core/cache.js';
import { resolvedInitialSystemGitPath, tryCommitAllLooseSync, tryExecGitSyncInProcess, tryResolveLooseHeadSync } from './core/git.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { withAmbientEnv } from './core/signing-env.js';
import { defaultWorkExecutor, immediateWorkExecResult, markImmediateWorkExecutor, type WorkExecResult, type WorkExecutor } from './runners/work.js';

const execFileAsync = promisify(execFile);
const cliEntrypoint = fileURLToPath(new URL('./cli.js', import.meta.url));

let cachedGitBinary: string | undefined;
let templateRootDir: string | undefined;
let emptyMainGitTemplate: string | undefined;
const seenCommittedRepoKeys = new Set<string>();
const committedRepoTemplates = new Map<string, string>();

function ensureTemplateRoot(): string {
  if (templateRootDir === undefined) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svega-git-tpl.noindex-')));
    templateRootDir = dir;
    process.once('exit', () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    });
  }
  return templateRootDir;
}

export function cachedRealGitPath(): string {
  if (cachedGitBinary === undefined) {
    const initial = resolvedInitialSystemGitPath();
    if (initial !== undefined) {
      cachedGitBinary = initial;
      return cachedGitBinary;
    }
    if (process.platform !== 'win32') {
      for (const dir of (process.env.PATH ?? '').split(delimiter)) {
        if (!dir) continue;
        const candidate = join(dir, 'git');
        const st = statSync(candidate, { throwIfNoEntry: false });
        if (st?.isFile() && (st.mode & 0o111) !== 0) {
          cachedGitBinary = candidate;
          return cachedGitBinary;
        }
      }
    }
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const raw = execFileSync(cmd, ['git'], { encoding: 'utf8' }).trim();
    cachedGitBinary = raw.split(/\r?\n/)[0]?.trim() ?? 'git';
  }
  return cachedGitBinary;
}

export function linkHostTools(bin: string): NodeJS.ProcessEnv {
  if (process.platform === 'win32') {
    return { PATH: [bin, dirname(process.execPath), dirname(cachedRealGitPath())].join(delimiter), ComSpec: process.env.ComSpec };
  }
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(cachedRealGitPath(), join(bin, 'git'));
  return { PATH: bin };
}

export function shellScript(command: string, args: readonly string[]): string | undefined {
  if (command === '/bin/sh' || command === 'sh') return args.length === 2 && args[0] === '-c' ? args[1] : undefined;
  if (!/(?:^|[\\/])cmd(?:\.exe)?$/i.test(command) || args.at(-2) !== '/c') return undefined;
  return args.at(-1)?.replace(/^"([\s\S]*)"$/, '$1');
}

export function checkOutLinkCommit(repo: string, worktree: string, branch: string, commit: string): void {
  const git = (cwd: string, ...args: string[]): void => {
    if (tryExecGitSyncInProcess(cwd, args, cleanTemplateGitEnv) === undefined) {
      throw new Error(`Unsupported in-process git fixture command: git ${args.join(' ')}`);
    }
  };
  git(repo, 'worktree', 'add', '-q', '-b', branch, worktree, `${commit}~1`);
  git(worktree, 'update-ref', `refs/heads/${branch}`, commit);
  git(worktree, 'read-tree', commit);
}

export function linkNodeExecutable(target: string): void {
  try {
    symlinkSync(process.execPath, target, 'file');
  } catch {
    linkSync(process.execPath, target);
  }
}

export function svegaBinary(t: { after(fn: () => void): void }, home: string): string {
  const script = join(process.cwd(), 'bin', 'svega');
  if (process.platform !== 'win32') return script;
  const preload = join(home, 'svega-preload.cjs');
  writeFileSync(preload, `const { basename } = require('node:path');
if (basename(process.execPath) === 'svega.exe') {
  const env = { ...process.env, NODE_OPTIONS: '' };
  const argv = [${JSON.stringify(script)}, basename(process.argv[1]), ...process.argv.slice(2)];
  process.exit(require('node:child_process').spawnSync(${JSON.stringify(process.execPath)}, argv, { env, stdio: 'inherit' }).status ?? 1);
}
`);
  const binary = join(home, 'svega.exe');
  linkNodeExecutable(binary);
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  });
  return binary;
}

export const hermeticGitEnv = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
} as const;

const cleanTemplateGitEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  ...hermeticGitEnv,
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

export function initEmptyMainGitRepo(
  targetRepoDir: string,
  user = { name: 'Test User', email: 'test@example.com' },
): void {
  if (
    ['darwin', 'linux', 'win32'].includes(process.platform)
    && !/[\r\n]/.test(user.name)
    && !/[\r\n]/.test(user.email)
  ) {
    const dotGit = join(targetRepoDir, '.git');
    for (const sub of ['objects/pack', 'refs/heads', 'refs/tags']) {
      mkdirSync(join(dotGit, sub), { recursive: true });
    }
    writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
    const darwinLines = process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : process.platform === 'win32' ? '\tignorecase = true\n' : '';
    writeFileSync(
      join(dotGit, 'config'),
      `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n${darwinLines}[user]\n\tname = ${user.name}\n\temail = ${user.email}\n`,
    );
    return;
  }
  if (
    emptyMainGitTemplate === undefined
    && user.name === 'Test User'
    && user.email === 'test@example.com'
  ) {
    const tpl = join(ensureTemplateRoot(), 'empty-main');
    mkdirSync(tpl, { recursive: true });
    execFileSync('git', ['init', '--template=', '-qb', 'main'], { cwd: tpl, env: cleanTemplateGitEnv });
    execFileSync('git', ['config', 'user.name', user.name], { cwd: tpl, env: cleanTemplateGitEnv });
    execFileSync('git', ['config', 'user.email', user.email], { cwd: tpl, env: cleanTemplateGitEnv });
    emptyMainGitTemplate = join(tpl, '.git');
  }
  mkdirSync(targetRepoDir, { recursive: true });
  if (emptyMainGitTemplate !== undefined && user.name === 'Test User' && user.email === 'test@example.com') {
    copyTemplateDirSync(emptyMainGitTemplate, join(targetRepoDir, '.git'));
    return;
  }
  execFileSync('git', ['init', '--template=', '-qb', 'main'], { cwd: targetRepoDir, env: cleanTemplateGitEnv });
  execFileSync('git', ['config', 'user.name', user.name], { cwd: targetRepoDir, env: cleanTemplateGitEnv });
  execFileSync('git', ['config', 'user.email', user.email], { cwd: targetRepoDir, env: cleanTemplateGitEnv });
}

export function initCommittedGitRepo(
  targetRepoDir: string,
  files: Readonly<Record<string, string>>,
  commitMessage = 'init',
): void {
  const key = JSON.stringify([commitMessage, Object.entries(files).sort(([a], [b]) => a.localeCompare(b))]);
  if (seenCommittedRepoKeys.has(key)) {
    let tpl = committedRepoTemplates.get(key);
    if (tpl === undefined && committedRepoTemplates.size < 16) {
      const tplDir = join(ensureTemplateRoot(), `committed-${committedRepoTemplates.size}`);
      tpl = tplDir;
      initEmptyMainGitRepo(tplDir);
      for (const [rel, content] of Object.entries(files)) {
        const abs = join(tplDir, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content);
      }
      const committed = withAmbientEnv(cleanTemplateGitEnv, () =>
        tryCommitAllLooseSync(tplDir, { message: commitMessage, allowEmpty: Object.keys(files).length === 0 }));
      if (committed === undefined) {
        if (Object.keys(files).length > 0) {
          execFileSync('git', ['add', '.'], { cwd: tplDir, env: cleanTemplateGitEnv });
          execFileSync('git', ['commit', '-qm', commitMessage], { cwd: tplDir, env: cleanTemplateGitEnv });
        } else {
          execFileSync('git', ['commit', '--allow-empty', '-qm', commitMessage], { cwd: tplDir, env: cleanTemplateGitEnv });
        }
      }
      committedRepoTemplates.set(key, tplDir);
    }
    if (tpl !== undefined) {
      copyTemplateDirSync(tpl, targetRepoDir);
      return;
    }
  } else {
    seenCommittedRepoKeys.add(key);
  }
  initEmptyMainGitRepo(targetRepoDir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(targetRepoDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  const fastCommitted = withAmbientEnv(cleanTemplateGitEnv, () =>
    tryCommitAllLooseSync(targetRepoDir, { message: commitMessage, allowEmpty: Object.keys(files).length === 0 }));
  if (fastCommitted !== undefined) {
    return;
  }
  if (Object.keys(files).length > 0) {
    execFileSync('git', ['add', '.'], { cwd: targetRepoDir, env: cleanTemplateGitEnv });
    execFileSync('git', ['commit', '-qm', commitMessage], { cwd: targetRepoDir, env: cleanTemplateGitEnv });
  } else {
    execFileSync('git', ['commit', '--allow-empty', '-qm', commitMessage], { cwd: targetRepoDir, env: cleanTemplateGitEnv });
  }
}

export interface CliRunResult {
  readonly code: number;
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function* singleChunkStream(text: string): AsyncGenerator<string> {
  yield text;
}

class InProcessExitSignal {
  readonly code: number;
  constructor(code: number) {
    this.code = code;
  }
}

function buildWorkExecResult(exitCode: number, stdoutText: string, stderrText = ''): WorkExecResult {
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

const EXPECTED_ROLLUP_QUERY_NORM = 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }';

export function evalSimpleGhShimInProcess(
  binDir: string,
  args: readonly string[],
  cwd = binDir,
  env: NodeJS.ProcessEnv = { PATH: [binDir, process.env.PATH ?? ''].filter(Boolean).join(delimiter) },
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const mergedPath = [binDir, env.PATH ?? process.env.PATH ?? ''].filter(Boolean).join(delimiter);
  const res = tryEvalSimpleGhShimOnPath(args, { cwd, env: { ...env, PATH: mergedPath } }, binDir);
  if (res === undefined) {
    throw new Error(`evalSimpleGhShimInProcess: unrecognized gh shim in ${binDir}`);
  }
  return {
    status: res.exitCode ?? 1,
    stdout: res.stdout.toString('utf8'),
    stderr: res.stderr.toString('utf8'),
  };
}

const immutableSharedGhShimMemo = new Map<string, string>();

function tryEvalSimpleGhShimOnPath(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  explicitBinDir?: string,
): WorkExecResult | undefined {
  const rawPath = explicitBinDir ?? envPath(options.env);
  if (!rawPath) return undefined;
  for (const dir of explicitBinDir !== undefined ? [explicitBinDir] : rawPath.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'gh');
    let text = immutableSharedGhShimMemo.get(candidate);
    if (text === undefined) {
      const st = statSync(candidate, { throwIfNoEntry: false });
      if (st === undefined) continue;
      if (!st.isFile() || st.size > 8192 || (process.platform !== 'win32' && (st.mode & 0o111) === 0)) return undefined;
      try { text = readFileSync(candidate, 'utf8'); } catch { return undefined; }
      if (text !== '#!/bin/sh\nexit 1\n' && (
        text.includes('read -r branch < "$root_dir/branch"')
        || text.includes('"$root_dir/gh-api.cjs"')
        || text.includes('read -r expected_head')
        || text.includes('read -r expected_pr < "$bin_dir/expected-pr"')
      )) {
        immutableSharedGhShimMemo.set(candidate, text);
      }
    }
    {
      const literalPrintf = /^#!\/bin\/sh\nprintf '%s(\\n)?' '([^']*)'\n?$/.exec(text);
      if (literalPrintf !== null && literalPrintf[2] !== undefined) {
        return buildWorkExecResult(0, `${literalPrintf[2]}${literalPrintf[1] ? '\n' : ''}`);
      }
      if (text === '#!/bin/sh\nprintf "error connecting to api.github.com\\ncheck your internet connection or https://githubstatus.com\\n" >&2\nexit 1\n') {
        return buildWorkExecResult(1, '', 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n');
      }
      if (text === '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "To get started with GitHub CLI, please run:  gh auth login\\n" >&2; exit 4; fi\nexit 1\n') {
        return args[0] === 'repo' && args[1] === 'view'
          ? buildWorkExecResult(4, '', 'To get started with GitHub CLI, please run:  gh auth login\n')
          : buildWorkExecResult(1, '');
      }
      if (text === '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "no git remotes found\\n" >&2; exit 1; fi\nexit 1\n') {
        return args[0] === 'repo' && args[1] === 'view'
          ? buildWorkExecResult(1, '', 'no git remotes found\n')
          : buildWorkExecResult(1, '');
      }
      if (text === '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "none of the git remotes configured for this repository point to a known GitHub host\\n" >&2; exit 1; fi\nexit 1\n') {
        return args[0] === 'repo' && args[1] === 'view'
          ? buildWorkExecResult(1, '', 'none of the git remotes configured for this repository point to a known GitHub host\n')
          : buildWorkExecResult(1, '');
      }
      if (text === '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "{\\"nameWithOwner\\":"; printf "HTTP 502\\n" >&2; exit 1; fi\nexit 1\n') {
        return args[0] === 'repo' && args[1] === 'view'
          ? buildWorkExecResult(1, '{"nameWithOwner":', 'HTTP 502\n')
          : buildWorkExecResult(1, '');
      }
      if (text === '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "not json"; exit 0; fi\nexit 1\n') {
        return args[0] === 'repo' && args[1] === 'view'
          ? buildWorkExecResult(0, 'not json')
          : buildWorkExecResult(1, '');
      }
      if (text === '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "{\\"nameWithOwner\\":\\"org/repo\\",\\"url\\":\\"https://github.com/org/repo\\"}"; exit 0; fi\nif [ "$1" = "api" ] && [ "$2" = "graphql" ]; then printf "offline" >&2; exit 1; fi\nexit 1\n') {
        if (args[0] === 'repo' && args[1] === 'view') return buildWorkExecResult(0, '{"nameWithOwner":"org/repo","url":"https://github.com/org/repo"}');
        if (args[0] === 'api' && args[1] === 'graphql') return buildWorkExecResult(1, '', 'offline');
        return buildWorkExecResult(1, '');
      }
      if (text === '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "{\\"nameWithOwner\\":\\"org/repo\\",\\"url\\":\\"https://github.com/org/repo\\"}"; exit 0; fi\nif [ "$1" = "api" ] && [ "$2" = "graphql" ]; then printf "error connecting to api.github.com\\ncheck your internet connection or https://githubstatus.com\\n" >&2; exit 1; fi\nexit 1\n') {
        if (args[0] === 'repo' && args[1] === 'view') return buildWorkExecResult(0, '{"nameWithOwner":"org/repo","url":"https://github.com/org/repo"}');
        if (args[0] === 'api' && args[1] === 'graphql') return buildWorkExecResult(1, '', 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n');
        return buildWorkExecResult(1, '');
      }
      if (text === '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "{\\"nameWithOwner\\":\\"org/repo\\",\\"url\\":\\"https://github.com/org/repo\\"}"; exit 0; fi\nif [ "$1" = "api" ] && [ "$2" = "graphql" ]; then printf "not json"; exit 0; fi\nexit 1\n') {
        if (args[0] === 'repo' && args[1] === 'view') return buildWorkExecResult(0, '{"nameWithOwner":"org/repo","url":"https://github.com/org/repo"}');
        if (args[0] === 'api' && args[1] === 'graphql') return buildWorkExecResult(0, 'not json');
        return buildWorkExecResult(1, '');
      }
      if (text.includes('printf \'{"data":{"repository":{"nameWithOwner":"org/repo"\'') && text.includes('b[0-9]*=*)')) {
        if (args[0] === 'repo' && args[1] === 'view') {
          return buildWorkExecResult(0, '{"nameWithOwner":"org/repo","url":"https://github.com/org/repo"}');
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          const isMismatched = text.includes("[ 'mismatched' = mismatched ]");
          const head = 'a'.repeat(40);
          let out = '{"data":{"repository":{"nameWithOwner":"org/repo"';
          let idx = 0;
          for (const arg of args) {
            if (/^b[0-9]+=/.test(arg)) {
              const br = arg.slice(arg.indexOf('=') + 1);
              if (isMismatched && br === 'svega/task-1') {
                out += `,"q${idx}":{"nodes":[{"number":5,"state":"MERGED","headRefOid":"${head}","headRefName":"${br}","mergedAt":"2026-01-01T00:00:00Z","mergeCommit":{"oid":"${head}"},"isCrossRepository":false,"baseRepository":{"nameWithOwner":"org/repo"},"commits":{"nodes":[{"commit":{"oid":"${head}","statusCheckRollup":null}}]}}],"pageInfo":{"hasNextPage":false}}`;
              } else {
                out += `,"q${idx}":{"nodes":[],"pageInfo":{"hasNextPage":false}}`;
              }
              idx += 1;
            }
          }
          out += '}}}';
          return buildWorkExecResult(0, out);
        }
        return buildWorkExecResult(1, '', `unexpected gh args: ${args.join(' ')}`);
      }
      if (text.includes('SVEGA_GH_BIN') && text.includes('Changed during observation')) {
        const storePathFile = join(dir, 'store-path');
        const changedFlag = join(dir, 'changed.flag');
        if (
          statSync(storePathFile, { throwIfNoEntry: false })?.isFile()
          && !statSync(changedFlag, { throwIfNoEntry: false })
          && ((args[0] === 'repo' && args[1] === 'view') || (args[0] === 'pr' && args[1] === 'view'))
        ) {
          const storePath = readFileSync(storePathFile, 'utf8').trim();
          const store = JSON.parse(readFileSync(storePath, 'utf8')) as { items: Array<{ title: string }> };
          if (store.items[0] !== undefined) store.items[0].title = 'Changed during observation';
          writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`);
          writeFileSync(changedFlag, 'changed');
        }
        if (args[0] === 'repo' && args[1] === 'view') {
          return buildWorkExecResult(0, JSON.stringify({ nameWithOwner: 'org/repo', url: 'https://github.com/org/repo' }));
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          const branches = args.filter((a) => /^b[0-9]+=/.test(a));
          const repository: Record<string, unknown> = { nameWithOwner: 'org/repo' };
          branches.forEach((_, i) => { repository[`q${i}`] = { nodes: [], pageInfo: { hasNextPage: false } }; });
          return buildWorkExecResult(0, JSON.stringify({ data: { repository } }));
        }
        return buildWorkExecResult(1, '');
      }
      if (text.includes('read -r expected_pr < "$bin_dir/expected-pr"') && text.includes('example/repo')) {
        let expectedPr = '';
        try {
          expectedPr = readFileSync(join(dir, 'expected-pr'), 'utf8').replace(/\r?\n$/, '');
        } catch {
          return undefined;
        }
        const head = (tryResolveLooseHeadSync(options.cwd) ?? tryExecGitSyncInProcess(options.cwd, ['rev-parse', 'HEAD'], options.env) ?? '').trim();
        const trunk = (tryExecGitSyncInProcess(options.cwd, ['rev-parse', 'refs/heads/main'], options.env) ?? '').trim();
        if (!head || !trunk) return undefined;
        if (args.length === 4 && args[0] === 'repo' && args[1] === 'view' && args[2] === '--json' && args[3] === 'defaultBranchRef,nameWithOwner,url') {
          return buildWorkExecResult(0, `{"defaultBranchRef":{"name":"main","target":{"oid":"${trunk}"}},"nameWithOwner":"example/repo"}\n`);
        }
        if (
          args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === expectedPr
          && args[3] === '--json' && args[4] === 'state,mergedAt,baseRefName,headRefOid,baseRefOid'
        ) {
          return buildWorkExecResult(0, `{"state":"OPEN","mergedAt":null,"baseRefName":"main","headRefOid":"${head}","baseRefOid":"${trunk}"}\n`);
        }
        if (args.length >= 2 && args[0] === 'api') {
          if (args.some((a) => a === '--hostname' || a.startsWith('--hostname='))) {
            return buildWorkExecResult(1, '', `Unexpected gh invocation: ${args.join(' ')}\n`);
          }
          if (args.length === 2 && args[1] === 'repos/example/repo/branches/main') {
            return buildWorkExecResult(0, `{"name":"main","commit":{"sha":"${trunk}"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}\n`);
          }
          if (args.length === 4 && args[1] === 'repos/example/repo/rules/branches/main?per_page=100' && args[2] === '--paginate' && args[3] === '--slurp') {
            return buildWorkExecResult(0, '[[]]\n');
          }
          if (
            args.length === 12 && args[1] === 'graphql' && args[2] === '--paginate' && args[3] === '--slurp'
            && args[4] === '-f' && (args[5] ?? '').startsWith('query=')
            && args[6] === '-f' && args[7] === 'owner=example' && args[8] === '-f' && args[9] === 'repo=repo'
            && args[10] === '-f' && args[11] === `oid=${head}`
          ) {
            const normQ = (args[5] ?? '').slice('query='.length).trim().replace(/\s+/g, ' ');
            if (normQ === EXPECTED_ROLLUP_QUERY_NORM) {
              return buildWorkExecResult(0, `[{"data":{"repository":{"object":{"oid":"${head}","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]\n`);
            }
          }
        }
        return buildWorkExecResult(1, '', `Unexpected gh invocation: ${args.join(' ')}\n`);
      }
      if (text.includes('< "$bin_dir/gh-state"') && text.includes('read -r expected_head') && text.includes('example/repo')) {
        const stateFile = join(dir, 'gh-state');
        let rawState: string;
        try { rawState = readFileSync(stateFile, 'utf8'); } catch { return undefined; }
        const [trunk = '', expectedHead = ''] = rawState.split(/\r?\n/);
        const head = (tryResolveLooseHeadSync(options.cwd) ?? tryExecGitSyncInProcess(options.cwd, ['rev-parse', 'HEAD'], options.env) ?? '').trim();
        if (!head) return undefined;
        if (head !== expectedHead) {
          return buildWorkExecResult(1, '', `head mismatch: ${head} != ${expectedHead}\n`);
        }
        if (args.length === 4 && args[0] === 'repo' && args[1] === 'view' && args[2] === '--json' && args[3] === 'defaultBranchRef,nameWithOwner,url') {
          return buildWorkExecResult(0, `{"nameWithOwner":"example/repo","defaultBranchRef":{"name":"main","target":{"oid":"${trunk}"}},"url":"https://github.com/example/repo"}\n`);
        }
        if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === '42' && args[3] === '--json' && args[4] === 'state,mergedAt,baseRefName,headRefOid,baseRefOid') {
          return buildWorkExecResult(0, `{"state":"OPEN","mergedAt":null,"baseRefName":"main","headRefOid":"${head}","baseRefOid":"${trunk}"}\n`);
        }
        if (
          args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === 'svega/task-1' && args[3] === '--json'
          && (args[4] === 'number,state,headRefOid' || args[4] === 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup')
        ) {
          return buildWorkExecResult(0, `{"number":42,"state":"OPEN","baseRefName":"main","baseRefOid":"${trunk}","headRefName":"svega/task-1","headRefOid":"${head}","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}\n`);
        }
        if (args.length >= 2 && args[0] === 'api') {
          if (args.some((a) => a === '--hostname' || a.startsWith('--hostname='))) {
            const ciRes = requiredCiFixture(args, { repo: 'example/repo', branch: 'main', trunk, head });
            if (ciRes === undefined) return buildWorkExecResult(1, '', `Unexpected gh invocation: ${args.join(' ')}\n`);
            return buildWorkExecResult(0, `${JSON.stringify(ciRes)}\n`);
          }
          if (args.length === 2 && args[1] === 'repos/example/repo/branches/main') {
            return buildWorkExecResult(0, `{"name":"main","commit":{"sha":"${trunk}"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}\n`);
          }
          if (args.length === 4 && args[1] === 'repos/example/repo/rules/branches/main?per_page=100' && args[2] === '--paginate' && args[3] === '--slurp') {
            return buildWorkExecResult(0, '[[]]\n');
          }
          if (
            args.length === 12 && args[1] === 'graphql' && args[2] === '--paginate' && args[3] === '--slurp'
            && args[4] === '-f' && (args[5] ?? '').startsWith('query=')
            && args[6] === '-f' && args[7] === 'owner=example' && args[8] === '-f' && args[9] === 'repo=repo'
            && args[10] === '-f' && args[11] === `oid=${head}`
          ) {
            const normQ = (args[5] ?? '').slice('query='.length).trim().replace(/\s+/g, ' ');
            if (normQ === EXPECTED_ROLLUP_QUERY_NORM) {
              return buildWorkExecResult(0, `[{"data":{"repository":{"object":{"oid":"${head}","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]\n`);
            }
          }
        }
        return buildWorkExecResult(1, '', `Unexpected gh invocation: ${args.join(' ')}\n`);
      }
      if (text.includes('< "$bin_dir/gh-state"') && text.includes('flag_file="$bin_dir/merged.flag"')) {
        const stateFile = join(dir, 'gh-state');
        if (!statSync(stateFile, { throwIfNoEntry: false })?.isFile()) return undefined;
        const [mode = '', branch = '', head = '', trunk = ''] = readFileSync(stateFile, 'utf8').split(/\r?\n/);
        const flagFile = join(dir, 'merged.flag');
        if (args.length >= 2 && args[0] === 'api') {
          if (args.some((a) => a === '--hostname' || a.startsWith('--hostname='))) {
            const ciRes = requiredCiFixture(args, { repo: 'org/repo', branch: 'main', head, trunk });
            if (ciRes !== undefined) return buildWorkExecResult(0, JSON.stringify(ciRes));
            return buildWorkExecResult(1, '', `unexpected gh args: ${args.join(' ')}`);
          }
          if (args.length === 2 && args[1] === 'repos/org/repo/branches/main') {
            return buildWorkExecResult(0, `{"name":"main","commit":{"sha":"${trunk}"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}`);
          }
          if (args.length === 4 && args[1] === 'repos/org/repo/rules/branches/main?per_page=100' && args[2] === '--paginate' && args[3] === '--slurp') {
            return buildWorkExecResult(0, '[[]]');
          }
          if (
            args.length === 12 && args[1] === 'graphql' && args[2] === '--paginate' && args[3] === '--slurp'
            && args[4] === '-f' && (args[5] ?? '').startsWith('query=')
            && args[6] === '-f' && args[7] === 'owner=org' && args[8] === '-f' && args[9] === 'repo=repo'
            && args[10] === '-f' && args[11] === `oid=${head}`
          ) {
            const normQ = (args[5] ?? '').slice('query='.length).trim().replace(/\s+/g, ' ');
            if (normQ === EXPECTED_ROLLUP_QUERY_NORM) {
              return buildWorkExecResult(0, `[{"data":{"repository":{"object":{"oid":"${head}","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]`);
            }
          }
          return buildWorkExecResult(1, '', `unexpected gh args: ${args.join(' ')}`);
        }
        if (args.length >= 2 && args[0] === 'repo' && args[1] === 'view') {
          return buildWorkExecResult(0, `{"defaultBranchRef":{"name":"main","target":{"oid":"${trunk}"}},"nameWithOwner":"org/repo","url":"https://github.com/org/repo"}`);
        }
        if (args.length >= 2 && args[0] === 'pr' && args[1] === 'merge') {
          writeFileSync(flagFile, '1');
          return buildWorkExecResult(0, '');
        }
        if (args.length >= 2 && args[0] === 'pr' && args[1] === 'view') {
          const target = args[2] ?? '';
          if (target !== '42' && target !== branch) {
            return buildWorkExecResult(1, '', 'no pull requests found');
          }
          if (statSync(flagFile, { throwIfNoEntry: false })?.isFile() && mode === 'merged') {
            return buildWorkExecResult(0, `{"number":42,"state":"MERGED","baseRefName":"main","baseRefOid":"${trunk}","headRefOid":"${head}","mergedAt":"2026-01-01T06:00:00.000Z","mergeCommit":{"oid":"${'9'.repeat(40)}"},"statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}`);
          }
          return buildWorkExecResult(0, `{"number":42,"state":"OPEN","baseRefName":"main","baseRefOid":"${trunk}","headRefOid":"${head}","mergedAt":null,"mergeCommit":null,"statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}`);
        }
        return buildWorkExecResult(1, '', `unexpected gh args: ${args.join(' ')}`);
      }
      if (text.includes('read -r branch < "$root_dir/branch"')) {
        const rootDir = dirname(dir);
        const branchFile = join(rootDir, 'branch');
        if (!statSync(branchFile, { throwIfNoEntry: false })?.isFile()) return undefined;
        const branch = readFileSync(branchFile, 'utf8').trim();
        const isRelease = text.includes('repos/lab/repo/branches/release');
        const trunkBranch = isRelease ? 'release' : 'main';
        const repoGitDir = join(rootDir, 'repo', '.git');
        let head = '';
        let trunk = '';
        const hFile = join(repoGitDir, 'refs', 'heads', branch);
        const tFile = join(repoGitDir, 'refs', 'remotes', 'origin', trunkBranch);
        try { head = readFileSync(hFile, 'utf8').trim(); } catch {
          head = (tryExecGitSyncInProcess(options.cwd, ['rev-parse', `refs/heads/${branch}`], options.env) ?? '').trim();
        }
        try { trunk = readFileSync(tFile, 'utf8').trim(); } catch {
          trunk = (tryExecGitSyncInProcess(options.cwd, ['rev-parse', `refs/remotes/origin/${trunkBranch}`], options.env) ?? '').trim();
        }
        if (!head || !trunk) return undefined;
        if (text.includes('"$root_dir/gh-api.cjs"')) {
          if (args.length >= 2 && args[0] === 'api') {
            if (args.some((a) => a === '--hostname' || a.startsWith('--hostname='))) {
              const ciRes = requiredCiFixture(args, { repo: 'lab/repo', branch: 'main', head, trunk });
              return ciRes !== undefined ? buildWorkExecResult(0, JSON.stringify(ciRes)) : buildWorkExecResult(1, '');
            }
            if (args.length === 2 && args[1] === 'repos/lab/repo/branches/main') {
              return buildWorkExecResult(0, `{"name":"main","commit":{"sha":"${trunk}"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}`);
            }
            if (args.length === 4 && args[1] === 'repos/lab/repo/rules/branches/main?per_page=100' && args[2] === '--paginate' && args[3] === '--slurp') {
              return buildWorkExecResult(0, '[[]]');
            }
            if (
              args.length === 12 && args[1] === 'graphql' && args[2] === '--paginate' && args[3] === '--slurp'
              && args[4] === '-f' && (args[5] ?? '').startsWith('query=')
              && args[6] === '-f' && args[7] === 'owner=lab' && args[8] === '-f' && args[9] === 'repo=repo'
              && args[10] === '-f' && args[11] === `oid=${head}`
            ) {
              const normQ = (args[5] ?? '').slice('query='.length).trim().replace(/\s+/g, ' ');
              if (normQ === EXPECTED_ROLLUP_QUERY_NORM) {
                return buildWorkExecResult(0, `[{"data":{"repository":{"object":{"oid":"${head}","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]`);
              }
            }
            return buildWorkExecResult(1, '');
          }
          if (args.length === 4 && args[0] === 'repo' && args[1] === 'view' && args[2] === '--json' && args[3] === 'defaultBranchRef,nameWithOwner,url') {
            return buildWorkExecResult(0, `{"defaultBranchRef":{"name":"main","target":{"oid":"${trunk}"}},"nameWithOwner":"lab/repo","url":"https://github.com/lab/repo"}`);
          }
          if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === branch && args[3] === '--json') {
            if (args[4] === 'number,state,headRefOid') return buildWorkExecResult(0, `{"number":42,"state":"OPEN","headRefOid":"${head}"}`);
            if (args[4] === 'number,headRefName,baseRefName,headRefOid') return buildWorkExecResult(0, `{"number":42,"headRefName":"${branch}","baseRefName":"main","headRefOid":"${head}"}`);
            if (args[4] === 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup') {
              return buildWorkExecResult(0, `{"number":42,"state":"OPEN","headRefOid":"${head}","mergedAt":null,"mergeCommit":null,"statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}`);
            }
          }
          if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === '42' && args[3] === '--json') {
            if (args[4] === 'state,mergedAt,baseRefName,headRefOid,baseRefOid' || args[4] === 'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup') {
              return buildWorkExecResult(0, `{"number":42,"state":"OPEN","baseRefName":"main","baseRefOid":"${trunk}","headRefOid":"${head}","mergedAt":null,"mergeCommit":null,"statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}`);
            }
            if (args[4] === 'state,mergedAt,baseRefName,headRefOid,mergeCommit') {
              return buildWorkExecResult(0, `{"number":42,"state":"OPEN","baseRefName":"main","headRefOid":"${head}","mergedAt":null,"mergeCommit":null}`);
            }
          }
          return buildWorkExecResult(1, '');
        }
        if (args[0] === 'api') {
          if (args[1] === `repos/lab/repo/branches/${trunkBranch}`) {
            return buildWorkExecResult(0, `{"name":"${trunkBranch}","commit":{"sha":"${trunk}"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}`);
          }
          if (args[1] === `repos/lab/repo/rules/branches/${trunkBranch}?per_page=100`) {
            return buildWorkExecResult(0, '[[]]');
          }
          if (args[1] === 'graphql') {
            return buildWorkExecResult(0, `[{"data":{"repository":{"object":{"oid":"${head}","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]`);
          }
          return buildWorkExecResult(1, '');
        }
        if (args[0] === 'repo') {
          return buildWorkExecResult(0, `{"defaultBranchRef":{"name":"${trunkBranch}","target":{"oid":"${trunk}"}},"nameWithOwner":"lab/repo","url":"https://github.com/lab/repo"}`);
        }
        if (args[1] === 'view') {
          return buildWorkExecResult(0, `{"number":42,"state":"OPEN","baseRefName":"${trunkBranch}","baseRefOid":"${trunk}","headRefOid":"${head}","mergedAt":null,"mergeCommit":null,"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"}]}`);
        }
        return buildWorkExecResult(1, '');
      }
      if (text.includes('FAKE_GH_PR') && text.includes('FAKE_GH_BRANCH') && text.includes('FAKE_GH_SHA')) {
        if (
          args[0] === 'pr' && args[1] === 'view'
          && Boolean(options.env.FAKE_GH_PR)
          && (args[2] === options.env.FAKE_GH_BRANCH || args[2] === options.env.FAKE_GH_PR)
        ) {
          return buildWorkExecResult(
            0,
            `{"number":${options.env.FAKE_GH_PR},"state":"OPEN","headRefOid":"${options.env.FAKE_GH_SHA ?? ''}","statusCheckRollup":[]}`,
          );
        }
        return buildWorkExecResult(1, '', 'no pull requests found\n');
      }
      if (text.includes('commits.proj.out') && text.includes('commits.raw.out') && text.includes('"$dir/../gh.log"')) {
        appendFileSync(join(dir, '..', 'gh.log'), `${JSON.stringify(args)}\n`);
        if (args[0] === 'pr') {
          if (statSync(join(dir, 'pr.err'), { throwIfNoEntry: false })?.isFile()) {
            return buildWorkExecResult(1, '', readFileSync(join(dir, 'pr.err'), 'utf8'));
          }
          return buildWorkExecResult(0, readFileSync(join(dir, 'pr.out'), 'utf8'));
        }
        if (args[0] === 'repo') {
          if (statSync(join(dir, 'repo.err'), { throwIfNoEntry: false })?.isFile()) {
            return buildWorkExecResult(1, '', readFileSync(join(dir, 'repo.err'), 'utf8'));
          }
          return buildWorkExecResult(0, readFileSync(join(dir, 'repo.out'), 'utf8'));
        }
        if (args[0] === 'api') {
          const projection = '{total_count,check_runs:[.check_runs[] | {id,head_sha,name,status,conclusion,details_url}]}';
          const isProj = args.some((a, idx) => idx > 0 && args[idx - 1] === '--jq' && a === projection);
          const hasCommits = args.some((a) => a.includes('/commits/'));
          const hasJobs = args.some((a) => a.includes('/actions/jobs/'));
          const hasAnn = args.some((a) => a.includes('/annotations?'));
          if (hasCommits) {
            if (statSync(join(dir, 'api.err'), { throwIfNoEntry: false })?.isFile()) {
              return buildWorkExecResult(1, '', readFileSync(join(dir, 'api.err'), 'utf8'));
            }
            return buildWorkExecResult(0, readFileSync(join(dir, isProj ? 'commits.proj.out' : 'commits.raw.out'), 'utf8'));
          }
          if (hasJobs) return buildWorkExecResult(0, readFileSync(join(dir, 'job.out'), 'utf8'));
          if (hasAnn) return buildWorkExecResult(0, readFileSync(join(dir, 'ann.out'), 'utf8'));
        }
        return buildWorkExecResult(1, '', 'unexpected gh call');
      }
      if (text.includes('"$dir/calls.jsonl"') && text.includes('"$dir/resp_graphql.out"')) {
        const emitFirstLine = (file: string): string => readFileSync(join(dir, file), 'utf8').split(/\r?\n/)[0] ?? '';
        if (text.includes('"$dir/pr42.out"') && text.includes('"$dir/prBranch.out"')) {
          appendFileSync(join(dir, 'calls.jsonl'), `${JSON.stringify(args)}\n`);
          if (args[0] === 'repo' && args[1] === 'view') {
            return buildWorkExecResult(0, emitFirstLine('repo.out'));
          }
          if (args[0] === 'pr' && args[1] === 'view') {
            if (args[2] !== '42' && args[2] !== 'svega/task-1') {
              return buildWorkExecResult(1, '', 'no pull requests found');
            }
            if (statSync(join(dir, 'pr.unreadable'), { throwIfNoEntry: false })?.isFile()) {
              return buildWorkExecResult(1, '', 'no pull requests found');
            }
            return buildWorkExecResult(0, emitFirstLine(args[2] === '42' ? 'pr42.out' : 'prBranch.out'));
          }
          if (args[0] === 'api') {
            const reqKey = args[1] ?? '';
            if (reqKey === 'graphql') return buildWorkExecResult(0, emitFirstLine('resp_graphql.out'));
            if (reqKey === 'repos/org/repo/branches/main') {
              if (statSync(join(dir, 'branch.unreadable'), { throwIfNoEntry: false })?.isFile()) {
                return buildWorkExecResult(1, '', 'branch unavailable');
              }
              return buildWorkExecResult(0, emitFirstLine('resp_branch.out'));
            }
            if (reqKey === 'repos/org/repo/rules/branches/main?per_page=100') {
              return buildWorkExecResult(0, emitFirstLine('resp_rules.out'));
            }
            return buildWorkExecResult(0, 'null');
          }
          return buildWorkExecResult(97, '', `write or unexpected gh operation blocked: ${args.join(' ')}`);
        }
        if (text.includes('"$dir/pr.out"')) {
          appendFileSync(join(dir, 'calls.jsonl'), `${JSON.stringify(args)}\n`);
          if (args[0] === 'repo' && args[1] === 'view') {
            if (statSync(join(dir, 'repo.fail'), { throwIfNoEntry: false })?.isFile()) {
              return buildWorkExecResult(1, '', 'unavailable');
            }
            return buildWorkExecResult(0, emitFirstLine('repo.out'));
          }
          if (args[0] === 'pr' && args[1] === 'view') {
            return buildWorkExecResult(0, emitFirstLine('pr.out'));
          }
          if (args[0] === 'api') {
            if (args[1] === 'graphql') {
              if (statSync(join(dir, 'runs.fail'), { throwIfNoEntry: false })?.isFile()) {
                return buildWorkExecResult(1, '', 'unavailable');
              }
              return buildWorkExecResult(0, emitFirstLine('resp_graphql.out'));
            }
            if (args[1] === 'repos/org/repo/branches/main') return buildWorkExecResult(0, emitFirstLine('resp_branch.out'));
            if (args[1] === 'repos/org/repo/rules/branches/main?per_page=100') return buildWorkExecResult(0, emitFirstLine('resp_rules.out'));
          }
          return buildWorkExecResult(1, '', `unavailable or unexpected: ${args.join(' ')}`);
        }
      }
      if (
        text.includes('SVEGA_TEST_GH_BRANCH')
        && text.includes('SVEGA_TEST_GH_NUMBER')
        && text.includes('repos/lab/repo/branches/main')
      ) {
        const logPath = options.env.SVEGA_TEST_GH_LOG;
        if (logPath) appendFileSync(logPath, `${JSON.stringify(args)}\n`);
        const reject = () => buildWorkExecResult(1, '', 'unexpected gh call');
        const branchFile = options.env.SVEGA_TEST_GH_BRANCH;
        if (!branchFile || !statSync(branchFile, { throwIfNoEntry: false })?.isFile()) return reject();
        const branch = readFileSync(branchFile, 'utf8').split(/\r?\n/)[0] ?? '';
        const curBranch = (tryExecGitSyncInProcess(options.cwd, ['symbolic-ref', '--short', 'HEAD'], options.env) ?? '').trim();
        if (!curBranch || curBranch !== branch) return reject();
        const head = (tryExecGitSyncInProcess(options.cwd, ['rev-parse', 'HEAD'], options.env) ?? '').trim();
        const trunk = (tryExecGitSyncInProcess(options.cwd, ['rev-parse', 'refs/heads/main'], options.env) ?? '').trim();
        if (!head || !trunk) return undefined;
        const numFile = options.env.SVEGA_TEST_GH_NUMBER;
        const hasLinked = Boolean(numFile && statSync(numFile, { throwIfNoEntry: false })?.isFile());
        const linked = hasLinked && numFile ? (readFileSync(numFile, 'utf8').split(/\r?\n/)[0] ?? '') : '';
        if (
          args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === branch && args[3] === '--json'
          && (args[4] === 'number,state,headRefOid' || args[4] === 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup')
        ) {
          if (!hasLinked) return buildWorkExecResult(1, '', 'no pull requests found');
          return buildWorkExecResult(0, `{"number":${linked},"state":"OPEN","headRefOid":"${head}","mergedAt":null,"mergeCommit":null,"statusCheckRollup":[]}`);
        }
        if (linked !== '42' && linked !== '43') return reject();
        if (args[0] === 'api') {
          if (args.length === 4 && args[1] === 'repos/lab/repo/branches/main' && args[2] === '--hostname' && args[3] === 'github.com') {
            return buildWorkExecResult(0, `{"name":"main","commit":{"sha":"${trunk}"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}`);
          }
          if (args.length === 6 && args[1] === 'repos/lab/repo/rules/branches/main?per_page=100' && args[2] === '--paginate' && args[3] === '--slurp' && args[4] === '--hostname' && args[5] === 'github.com') {
            return buildWorkExecResult(0, '[[]]');
          }
          if (
            args.length === 14 && args[1] === 'graphql' && args[2] === '--paginate' && args[3] === '--slurp'
            && args[4] === '-f' && args[6] === '-f' && args[7] === 'owner=lab' && args[8] === '-f' && args[9] === 'repo=repo'
            && args[10] === '-f' && args[11] === `oid=${head}` && args[12] === '--hostname' && args[13] === 'github.com'
          ) {
            return buildWorkExecResult(0, `[{"data":{"repository":{"object":{"oid":"${head}","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]`);
          }
          return reject();
        }
        if (args.length === 4 && args[0] === 'repo' && args[1] === 'view' && args[2] === '--json' && args[3] === 'defaultBranchRef,nameWithOwner,url') {
          return buildWorkExecResult(0, `{"defaultBranchRef":{"name":"main","target":{"oid":"${trunk}"}},"nameWithOwner":"lab/repo","url":"https://github.com/lab/repo"}`);
        }
        if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === linked && args[3] === '--json' && args[4] === 'state,mergedAt,baseRefName,headRefOid,baseRefOid') {
          return buildWorkExecResult(0, `{"state":"OPEN","mergedAt":null,"baseRefName":"main","headRefOid":"${head}","baseRefOid":"${trunk}"}`);
        }
        return reject();
      }
      if (
        text === '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$SVEGA_TEST_GH_LOG"\nexit 1\n'
        || text === '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$SVEGA_TEST_GH_LOG"\nexit 1'
      ) {
        const logPath = options.env.SVEGA_TEST_GH_LOG;
        if (logPath) appendFileSync(logPath, `${args.join(' ')}\n`);
        return buildWorkExecResult(1, '');
      }
      if (
        text.includes('printf \'%s\\n\' "$PWD|$*" >> "$dir/calls.log"')
        && text.includes('IFS= read -r _out < "$dir/payload.out"')
        && statSync(join(dir, 'pause'), { throwIfNoEntry: false }) === undefined
        && statSync(join(dir, 'payload.out'), { throwIfNoEntry: false })?.isFile()
      ) {
        appendFileSync(join(dir, 'calls.log'), `${options.cwd}|${args.join(' ')}\n`);
        const payload = readFileSync(join(dir, 'payload.out'), 'utf8').replace(/\r?\n.*$/s, '');
        return buildWorkExecResult(0, payload);
      }
      const ghCallLog = options.env.GH_CALL_LOG;
      if (ghCallLog && text.includes('>> "$GH_CALL_LOG"')) {
        if (text.includes('SVEGA_TEST_MERGE_COMMIT')) {
          appendFileSync(ghCallLog, `${args.join(' ')}\n`);
          if (args[0] === 'pr') {
            return buildWorkExecResult(0, `{"state":"MERGED","mergeCommit":{"oid":"${options.env.SVEGA_TEST_MERGE_COMMIT ?? ''}"},"baseRefName":"main","changedFiles":1}\n`);
          }
          if (args[0] === 'repo') return buildWorkExecResult(0, '{"nameWithOwner":"test/repo"}\n');
          if (args[0] === 'api') return buildWorkExecResult(1, '', 'unavailable\n');
          return buildWorkExecResult(1, '');
        }
        const recheckMatch = /pr\) printf '%s\\n' '([^']+)' ;;/.exec(text);
        if (recheckMatch?.[1] !== undefined && text.includes(`repo) printf '%s\\n' '{"nameWithOwner":"test/repo"}' ;;`)) {
          appendFileSync(ghCallLog, `${args.join(' ')}\n`);
          if (args[0] === 'pr') return buildWorkExecResult(0, `${recheckMatch[1]}\n`);
          if (args[0] === 'repo') return buildWorkExecResult(0, '{"nameWithOwner":"test/repo"}\n');
          if (args[0] === 'api') return buildWorkExecResult(1, '', 'unavailable\n');
          return buildWorkExecResult(1, '');
        }
        if (text.includes('SVEGA_PR_KIND') && text.includes('synthetic private fixture error')) {
          appendFileSync(ghCallLog, `["${args[0] ?? ''}"]\n`);
          if (args[0] === 'pr') {
            const kind = options.env.SVEGA_PR_KIND ?? '';
            const sha = options.env.SVEGA_MERGE_SHA ?? '';
            const out = kind === 'open'
              ? '{"state":"OPEN"}'
              : kind === 'unknown'
                ? '{"state":"WHAT"}'
                : kind === 'missing-branch'
                  ? `{"state":"MERGED","mergeCommit":{"oid":"${sha}"},"changedFiles":1}`
                  : `{"state":"MERGED","mergeCommit":{"oid":"${sha}"},"baseRefName":"main","changedFiles":1}`;
            return buildWorkExecResult(0, out);
          }
          if (args[0] === 'repo') return buildWorkExecResult(0, '{"nameWithOwner":"test/repo"}');
          if (args[0] === 'api') return buildWorkExecResult(1, '', 'synthetic private fixture error');
          return buildWorkExecResult(1, '');
        }
      }
    }
    return undefined;
  }
  return undefined;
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

function envPath(env: NodeJS.ProcessEnv): string | undefined {
  return env.PATH ?? (process.platform === 'win32' ? env.Path : undefined);
}

function isRealNodeOnPath(rawPath: string | undefined): boolean {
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

function expandNpmRunScript(script: string, cwd: string): string {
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

function parseSimpleShellWords(script: string): string[] | undefined {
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

async function tryRunInProcessNodeScript(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  allowDirectFile = false,
): Promise<WorkExecResult | undefined> {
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

export const inProcessCliWorkExecutor: WorkExecutor = markImmediateWorkExecutor((command, args, execOptions) => {
  if (command === 'gh') {
    const fakeGh = tryRunInstalledFakeGhInProcess(args, execOptions, (helperPath, helperArgs) => {
      let syncRes: WorkExecResult | undefined;
      try {
        const helperSource = readFileSync(helperPath, 'utf8');
        if (!/\b(?:async|await|Promise|setTimeout|setInterval)\b/.test(helperSource)) {
          let out = '';
          let err = '';
          const fakeProc = {
            ...process,
            cwd: () => execOptions.cwd,
            env: { ...execOptions.env },
            argv: [process.execPath, helperPath, ...helperArgs],
            stdout: { write: (c: string | Uint8Array) => { out += typeof c === 'string' ? c : Buffer.from(c).toString('utf8'); return true; } },
            stderr: { write: (c: string | Uint8Array) => { err += typeof c === 'string' ? c : Buffer.from(c).toString('utf8'); return true; } },
            exit: (code = 0) => { throw new InProcessExitSignal(Number(code)); },
          };
          const script = new vm.Script(
            `(function(require, process, __filename, __dirname) {\n${helperSource}\n})`,
            { filename: helperPath },
          );
          const fn = script.runInThisContext() as (r: NodeRequire, p: unknown, fn: string, dn: string) => void;
          try {
            fn(createRequire(helperPath), fakeProc, helperPath, dirname(helperPath));
            syncRes = buildWorkExecResult(0, out, err);
          } catch (e) {
            if (e instanceof InProcessExitSignal) {
              syncRes = buildWorkExecResult(e.code, out, err);
            } else {
              const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
              syncRes = buildWorkExecResult(1, out, `${err}${msg}\n`);
            }
          }
        }
      } catch {}
      return syncRes;
    });
    if (fakeGh !== undefined) return immediateWorkExecResult(fakeGh);
    const simpleGh = tryEvalSimpleGhShimOnPath(args, execOptions);
    if (simpleGh !== undefined) return immediateWorkExecResult(simpleGh);
  }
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
    try {
      const subprocessPromise = execFileAsync(
        process.execPath,
        [cliEntrypoint, ...argv],
        {
          cwd: options.cwd,
          env: options.env,
          timeout: options.timeoutMs ?? 60_000,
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
      return { code, status: code, stdout, stderr };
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
    workExecutor: options.workExecutor ?? inProcessCliWorkExecutor,
    ...(options.formalTypedExecutor === undefined ? {} : { formalTypedExecutor: options.formalTypedExecutor }),
    ...(options.commandExecutor === undefined ? {} : { commandExecutor: options.commandExecutor }),
  });
  const code = options.env !== undefined ? await withAmbientEnv(options.env, execute) : await execute();
  return { code, status: code, stdout, stderr };
}
