import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import vm from 'node:vm';
import { tryRunInstalledFakeGhInProcess } from './cli-landing.test.fixture.js';
import { buildWorkExecResult, envPath, InProcessExitSignal } from './cli-node.test.fixture.js';
import { runCliInProcess as runSession, sessionWorkExecutor } from './cli-session.test.fixture.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { immediateWorkExecResult, markImmediateWorkExecutor, type WorkExecResult, type WorkExecutor } from './runners/work.js';

export {
  checkOutLinkCommit,
  hermeticGitEnv,
  initCommittedGitRepo,
  initEmptyMainGitRepo,
} from './git-repo.test.fixture.js';
export { shellScript, type CliRunResult } from './cli-session.test.fixture.js';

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
  return sessionWorkExecutor(command, args, execOptions);
});

export function runCliInProcess(
  argv: Parameters<typeof runSession>[0],
  options: Parameters<typeof runSession>[1] = {},
): ReturnType<typeof runSession> {
  return runSession(argv, { ...options, workExecutor: options.workExecutor ?? inProcessCliWorkExecutor });
}
