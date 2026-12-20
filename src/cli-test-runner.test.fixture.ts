import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format, promisify } from 'node:util';
import vm from 'node:vm';
import { tryRunInstalledFakeGhInProcess } from './cli-landing.test.fixture.js';
import { runCli } from './cli-main.js';
import { copyTemplateDirSync } from './core/cache.js';
import { resolvedInitialSystemGitPath, tryCommitAllLooseSync, tryExecGitSyncInProcess } from './core/git.js';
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

const cleanTemplateGitEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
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
    (process.platform === 'darwin' || process.platform === 'linux')
    && !/[\r\n]/.test(user.name)
    && !/[\r\n]/.test(user.email)
  ) {
    const dotGit = join(targetRepoDir, '.git');
    for (const sub of ['objects/pack', 'refs/heads', 'refs/tags']) {
      mkdirSync(join(dotGit, sub), { recursive: true });
    }
    writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
    const darwinLines = process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : '';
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

function tryEvalSimpleGhShimOnPath(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): WorkExecResult | undefined {
  const rawPath = options.env.PATH;
  if (!rawPath || process.platform === 'win32') return undefined;
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'gh');
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (st === undefined) continue;
    if (st.isFile() && st.size <= 8192 && (st.mode & 0o111) !== 0) {
      let text = '';
      try { text = readFileSync(candidate, 'utf8'); } catch { return undefined; }
      const literalPrintf = /^#!\/bin\/sh\nprintf '%s(\\n)?' '([^']*)'\n?$/.exec(text);
      if (literalPrintf !== null && literalPrintf[2] !== undefined) {
        return buildWorkExecResult(0, `${literalPrintf[2]}${literalPrintf[1] ? '\n' : ''}`);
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

async function tryRunInProcessNodeScript(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  allowDirectFile = false,
): Promise<WorkExecResult | undefined> {
  let evalCode: string | undefined;
  let testMode = false;
  let targetFile: string | undefined;
  const scriptArgs: string[] = [];
  let afterDashDash = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (afterDashDash) {
      scriptArgs.push(arg);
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
    if (arg.startsWith('--test-reporter=') || arg.startsWith('--input-type=')) {
      continue;
    }
    if (arg.startsWith('-')) {
      return undefined;
    }
    if (targetFile === undefined) {
      targetFile = arg;
      for (let j = i + 1; j < args.length; j++) {
        const tail = args[j];
        if (tail !== undefined) scriptArgs.push(tail);
      }
      break;
    }
  }

  if (evalCode === undefined && targetFile === undefined) return undefined;
  if (evalCode === undefined && !testMode && !allowDirectFile) return undefined;

  let sourceToRun: string;
  let filenameForScript: string;
  if (evalCode !== undefined) {
    sourceToRun = evalCode;
    filenameForScript = join(options.cwd, '[eval]');
  } else {
    if (targetFile === undefined) return undefined;
    filenameForScript = isAbsolute(targetFile) ? targetFile : resolve(options.cwd, targetFile);
    if (!statSync(filenameForScript, { throwIfNoEntry: false })?.isFile()) return undefined;
    sourceToRun = readFileSync(filenameForScript, 'utf8');
  }

  if (/\b(?:setInterval|setTimeout|worker_threads|spawn|fork|Atomics|SharedArrayBuffer)\b|process\.kill\b/.test(sourceToRun)) {
    return undefined;
  }

  let stdoutText = '';
  let stderrText = '';
  let registeredTests: { readonly name: string; readonly fn: () => unknown }[] = [];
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
    { default: undefined as unknown },
  );
  testFn.default = testFn;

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

  const fakeProcess = {
    ...process,
    cwd: () => options.cwd,
    env: { ...options.env },
    argv: evalCode !== undefined
      ? [process.execPath, ...scriptArgs]
      : [process.execPath, filenameForScript, ...scriptArgs],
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
    const scriptDir = dirname(filenameForScript);
    const req = (s: string) => loadLocalModuleSync(s, scriptDir);
    const impDef = (s: string) => {
      const m = loadLocalModuleSync(s, scriptDir);
      return typeof m === 'object' && m !== null && 'default' in m ? (m as { default: unknown }).default : m;
    };
    const dynImp = async (s: string) => {
      const m = loadLocalModuleSync(s, scriptDir);
      return typeof m === 'object' && m !== null ? m : { default: m };
    };
    const transformedTop = transpileSimpleEsmToCommonJs(sourceToRun);
    const topMod = { exports: {} as Record<string, unknown> };
    const topScript = new vm.Script(
      `(async function(exports, require, module, __filename, __dirname, __importSync, __importDefaultSync, __dynamicImport, process, console) {\n${transformedTop}\n})`,
      { filename: filenameForScript },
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
    await runTop(topMod.exports, req, topMod, filenameForScript, scriptDir, req, impDef, dynImp, fakeProcess, fakeConsole);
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
    for (let idx = 0; idx < registeredTests.length; idx++) {
      const entry = registeredTests[idx];
      if (entry === undefined) continue;
      tapLines.push(`# Subtest: ${entry.name}`);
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
    tapLines.push('# skipped 0');
    tapLines.push('# todo 0');
    tapLines.push('# duration_ms 0.1');
    stdoutText += `${tapLines.join('\n')}\n`;
    return buildWorkExecResult(failed > 0 ? 1 : 0, stdoutText, stderrText);
  }

  return buildWorkExecResult(0, stdoutText, stderrText);
}

const inProcessCliWorkExecutor: WorkExecutor = markImmediateWorkExecutor((command, args, execOptions) => {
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
  if ((command === '/bin/sh' || command === 'sh') && args.length === 2 && args[0] === '-c' && args[1] !== undefined) {
    const shRes = tryEvalSimpleShellProbe(args[1], execOptions);
    if (shRes !== undefined) return immediateWorkExecResult(shRes);
  }
  if (command === process.execPath || basename(command) === 'node' || basename(command) === 'node.exe') {
    return tryRunInProcessNodeScript(args, execOptions).then((nodeRes) =>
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
  });
  const code = options.env !== undefined ? await withAmbientEnv(options.env, execute) : await execute();
  return { code, status: code, stdout, stderr };
}
