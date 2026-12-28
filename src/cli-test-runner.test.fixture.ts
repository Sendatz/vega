import { execFile } from 'node:child_process';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { tryRunInstalledFakeGhInProcess } from './cli-landing.test.fixture.js';
import { runCli, type CliIO } from './cli-main.js';
import {
  buildWorkExecResult,
  envPath,
  expandNpmRunScript,
  InProcessExitSignal,
  isObjectRecord,
  isRealNodeOnPath,
  parseSimpleShellWords,
  tryRunInProcessNodeScript,
} from './cli-node.test.fixture.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { withAmbientEnv } from './core/signing-env.js';
import { defaultWorkExecutor, immediateWorkExecResult, markImmediateWorkExecutor, type WorkExecResult, type WorkExecutor } from './runners/work.js';

export {
  checkOutLinkCommit,
  hermeticGitEnv,
  initCommittedGitRepo,
  initEmptyMainGitRepo,
} from './git-repo.test.fixture.js';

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
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (st === undefined) continue;
    if (!st.isFile() || st.size > 8192 || (process.platform !== 'win32' && (st.mode & 0o111) === 0)) return undefined;
    let text: string;
    try { text = readFileSync(candidate, 'utf8'); } catch { return undefined; }
    {
      const literalPrintf = /^#!\/bin\/sh\nprintf '%s(\\n)?' '([^']*)'\n?$/.exec(text);
      if (literalPrintf !== null && literalPrintf[2] !== undefined) {
        return buildWorkExecResult(0, `${literalPrintf[2]}${literalPrintf[1] ? '\n' : ''}`);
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
    workExecutor: options.workExecutor ?? inProcessCliWorkExecutor,
    ...(options.formalTypedExecutor === undefined ? {} : { formalTypedExecutor: options.formalTypedExecutor }),
    ...(options.commandExecutor === undefined ? {} : { commandExecutor: options.commandExecutor }),
  });
  const code = options.env !== undefined ? await withAmbientEnv(options.env, execute) : await execute();
  return { code, status: code, stdout, stderr };
}
