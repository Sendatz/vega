import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { tryExecGitSyncInProcess } from './core/git.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import type { WorkExecResult } from './runners/work.js';

export function landingFeature(coveredFiles: string[], probe: string, bug = false) {
  const exercise = process.platform === 'win32'
    ? `"${process.execPath}" -e "const fs=require('node:fs'),e=process.env;const ready=fs.existsSync(e.SVEGA_REPO_ROOT+'/${probe}');fs.writeFileSync(e.SVEGA_OBSERVED_JSON,JSON.stringify({ready}));process.exit(ready?0:1)"`
    : `if [ -f "$SVEGA_REPO_ROOT/${probe}" ]; then printf '{"ready":true}'; else printf '{"ready":false}'; exit 1; fi > "$SVEGA_OBSERVED_JSON"`;
  return {
    drivers: [{
      id: 'smoke', kind: 'cli', exercise,
      envTemplate: { SVEGA_EXPECTED_JSON: '{"ready":true}', ...(bug ? { SVEGA_BEFORE_JSON: '{"ready":false}' } : {}) },
    }],
    featureMap: [{ id: 'app', coveredFiles, driverId: 'smoke', scenario: 'change installed', required: true }],
  };
}

export function landingEnvironment(reviewer = 'reviewer') {
  return {
    SVEGA_VERIFIER_SIGNING_KEY: 'synthetic-landing-key', SVEGA_AUTHORIZED_VERIFIERS: reviewer,
    SVEGA_PR_NUMBER: '42', SVEGA_UNATTENDED_FEATURES: 'app', SVEGA_AUDIT_PERCENT: '0',
  };
}

let sharedRiskLandingGhShim: string | undefined;
let sharedRiskLandingGhShimRealpath: string | undefined;

export function ensureSharedRiskLandingGhShim(): string {
  if (sharedRiskLandingGhShim !== undefined) return sharedRiskLandingGhShim;
  const dir = mkdtempSync(join(tmpdir(), 'svega-risk-landing-gh-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const shim = join(dir, 'gh');
  writeFileSync(shim, `#!/bin/sh
set -eu
PATH="/usr/bin:/bin:\${PATH-}"
bin_dir="\${0%/*}"
[ -f "$bin_dir/gh-state" ] || exit 1
{
  read -r log || [ -n "$log" ]
  read -r head || [ -n "$head" ]
  read -r trunk || [ -n "$trunk" ]
  read -r pr || [ -n "$pr" ]
} < "$bin_dir/gh-state"
api_helper="$bin_dir/gh-api.cjs"
if [ -n "\${ADMISSION_LOG-}" ]; then
  if [ "$1 $2" = 'pr merge' ]; then
    printf '%s\\n' "$*" >> "$ADMISSION_LOG"
    if [ "$*" = "pr merge $pr --squash --auto --match-head-commit $head" ]; then
      : > "$bin_dir/queued"
      exit 0
    fi
  fi
  if [ "$1 $2" = 'repo view' ]; then
    printf '{"defaultBranchRef":{"name":"main","target":{"oid":"%s"}},"nameWithOwner":"org/repo"}' "$trunk"
    exit 0
  fi
  if [ "$1 $2" = 'api graphql' ] && [ "$3" = --paginate ]; then
    if [ -n "\${ADMISSION_MUTATE-}" ]; then printf '{}' > "$ADMISSION_MUTATE"; fi
    if [ "\${ADMISSION_CI-}" = missing ]; then
      printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[],"totalCount":0,"pageInfo":{"hasNextPage":false}}}}}}}]' "$head"
      exit 0
    fi
  fi
  if [ -f "$bin_dir/queued" ]; then
    if [ "$1 $2" = 'pr view' ]; then
      printf '{"state":"OPEN","baseRefName":"main","headRefOid":"%s"}' "$head"
      exit 0
    fi
    if [ "$1 $2" = 'api graphql' ]; then
      printf '{"data":{"repository":{"pullRequest":{"state":"OPEN","baseRefName":"main","headRefOid":"%s","mergeQueueEntry":{"state":"QUEUED","headCommit":{"oid":"%s"}}}}}}' "$head" "$head"
      exit 0
    fi
  fi
fi
if [ "$#" -ge 2 ] && [ "$1" = api ]; then
  if [ -f "$bin_dir/gh-custom-api" ]; then
    exec '${process.execPath}' "$api_helper" "$@"
  fi
  valid_host() {
    case "$1" in ''|-*|*[[:space:][:cntrl:]]*) return 1 ;; esac
    return 0
  }
  host_count=0
  for a in "$@"; do
    case "$a" in
      --hostname=*) exec '${process.execPath}' "$api_helper" "$@" ;;
      --hostname) host_count=$((host_count + 1)) ;;
    esac
  done
  if [ "$host_count" -gt 1 ]; then
    exec '${process.execPath}' "$api_helper" "$@"
  fi
  if { [ "$#" -eq 2 ] && [ "$host_count" -eq 0 ]; } || { [ "$#" -eq 4 ] && [ "$3" = --hostname ] && valid_host "$4"; }; then
    if [ "$2" = 'repos/org/repo/branches/main' ]; then
      printf '%s %s\\n' "$1" "$2" >> "$log"
      printf '{"name":"main","commit":{"sha":"%s"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}' "$trunk"
      exit 0
    fi
  fi
  if { [ "$#" -eq 4 ] && [ "$host_count" -eq 0 ]; } || { [ "$#" -eq 6 ] && [ "$5" = --hostname ] && valid_host "$6"; }; then
    if [ "$2" = 'repos/org/repo/rules/branches/main?per_page=100' ] && [ "$3" = --paginate ] && [ "$4" = --slurp ]; then
      printf '%s %s\\n' "$1" "$2" >> "$log"
      printf '[[]]'
      exit 0
    fi
  fi
  if { [ "$#" -eq 12 ] && [ "$host_count" -eq 0 ]; } || { [ "$#" -eq 14 ] && [ "\${13}" = --hostname ] && valid_host "\${14}"; }; then
    if [ "$2" = graphql ] && [ "$3" = --paginate ] && [ "$4" = --slurp ] && [ "$5" = -f ] && [ "$7" = -f ] && [ "$8" = 'owner=org' ] && [ "$9" = -f ] && [ "\${10}" = 'repo=repo' ] && [ "\${11}" = -f ] && [ "\${12}" = "oid=$head" ]; then
      case "$6" in
        query=*)
          set -f
          old_ifs="$IFS"
          IFS=' \t\r\n'
          norm_q=''
          for w in \${6#query=}; do norm_q="\${norm_q:+$norm_q }$w"; done
          IFS="$old_ifs"
          set +f
          if [ "$norm_q" = 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }' ]; then
            printf '%s %s\\n' "$1" "$2" >> "$log"
            printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"%s","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]' "$head" "\${ADMISSION_CI-SUCCESS}"
            exit 0
          fi
          ;;
      esac
    fi
  fi
  if [ -f "$bin_dir/gh-queue-absence" ] && [ "$#" -eq 14 ] && [ "$2" = graphql ] && [ "$3" = -f ] && [ "$5" = -f ] && [ "$6" = 'owner=org' ] && [ "$7" = -f ] && [ "$8" = 'name=repo' ] && [ "$9" = -f ] && [ "\${10}" = 'branch=main' ] && [ "\${11}" = -f ] && [ "\${12}" = 'qualified=refs/heads/main' ] && [ "\${13}" = --hostname ] && [ "\${14}" = 'github.com' ]; then
    if [ "$4" = 'query=query($owner:String!,$name:String!,$branch:String!,$qualified:String!){repository(owner:$owner,name:$name){nameWithOwner ref(qualifiedName:$qualified){name target{oid}} mergeQueue(branch:$branch){id}}}' ]; then
      printf '%s %s\\n' "$1" "$2" >> "$log"
      printf '{"data":{"repository":{"nameWithOwner":"org/repo","ref":{"name":"main","target":{"oid":"%s"}},"mergeQueue":null}}}' "$trunk"
      exit 0
    fi
  fi
  exec '${process.execPath}' "$api_helper" "$@"
fi
branch=''
if [ -f .git ]; then
  IFS=' ' read -r _ gd < .git || true
  if [ -n "$gd" ] && [ -f "$gd/HEAD" ]; then
    read -r h < "$gd/HEAD" || true
    case "$h" in 'ref: refs/heads/'*) branch="\${h#ref: refs/heads/}" ;; esac
  fi
elif [ -f .git/HEAD ]; then
  read -r h < .git/HEAD || true
  case "$h" in 'ref: refs/heads/'*) branch="\${h#ref: refs/heads/}" ;; esac
fi
[ -n "$branch" ] || branch="$(git rev-parse --abbrev-ref HEAD)"
state='OPEN'; merged_at='null'; merge_commit='null'
if [ -f "$log" ]; then
  while IFS= read -r _line || [ -n "$_line" ]; do
    if [ "$_line" = 'pr merge' ]; then
      state='MERGED'; merged_at='"2026-01-01T06:00:00.000Z"'; merge_commit='{"oid":"${'9'.repeat(40)}"}'
      break
    fi
  done < "$log"
fi
log_call() { printf '%s %s\\n' "$1" "$2" >> "$log"; }
if [ "$#" -eq 4 ] && [ "$1" = repo ] && [ "$2" = view ] && [ "$3" = --json ] && [ "$4" = 'defaultBranchRef,nameWithOwner,url' ]; then
  log_call "$1" "$2"
  printf '{"defaultBranchRef":{"name":"main","target":{"oid":"%s"}},"nameWithOwner":"org/repo","url":"https://github.com/org/repo"}' "$trunk"
  exit 0
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = "$branch" ] && [ "$4" = --json ]; then
  case "$5" in
    'number,state,headRefOid')
      log_call "$1" "$2"; printf '{"number":%s,"state":"%s","headRefOid":"%s"}' "$pr" "$state" "$head"; exit 0 ;;
    'number,headRefName,baseRefName,headRefOid')
      log_call "$1" "$2"; printf '{"number":%s,"headRefName":"%s","baseRefName":"main","headRefOid":"%s"}' "$pr" "$branch" "$head"; exit 0 ;;
    'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup')
      log_call "$1" "$2"; printf '{"number":%s,"state":"%s","mergedAt":%s,"mergeCommit":%s,"headRefOid":"%s","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}' "$pr" "$state" "$merged_at" "$merge_commit" "$head"; exit 0 ;;
  esac
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = "$pr" ] && [ "$4" = --json ]; then
  case "$5" in
    'state,mergedAt,baseRefName,headRefOid,baseRefOid')
      log_call "$1" "$2"; printf '{"number":%s,"state":"%s","mergedAt":%s,"baseRefName":"main","baseRefOid":"%s","headRefOid":"%s"}' "$pr" "$state" "$merged_at" "$trunk" "$head"; exit 0 ;;
    'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup')
      log_call "$1" "$2"; printf '{"number":%s,"state":"%s","mergedAt":%s,"baseRefName":"main","baseRefOid":"%s","headRefOid":"%s","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}' "$pr" "$state" "$merged_at" "$trunk" "$head"; exit 0 ;;
    'state,mergedAt,baseRefName,headRefOid,mergeCommit')
      log_call "$1" "$2"; printf '{"number":%s,"state":"%s","mergedAt":%s,"mergeCommit":%s,"baseRefName":"main","headRefOid":"%s"}' "$pr" "$state" "$merged_at" "$merge_commit" "$head"; exit 0 ;;
    'state,mergedAt,mergeCommit')
      log_call "$1" "$2"; printf '{"state":"%s","mergedAt":%s,"mergeCommit":%s}' "$state" "$merged_at" "$merge_commit"; exit 0 ;;
  esac
fi
if [ "$#" -eq 6 ] && [ "$1" = pr ] && [ "$2" = merge ] && [ "$3" = "$pr" ] && [ "$4" = --squash ] && [ "$5" = --match-head-commit ] && [ "$6" = "$head" ]; then
  log_call "$1" "$2"
  exit 0
fi
exec '${process.execPath}' "$api_helper" "$@"
`, { mode: 0o755 });
  sharedRiskLandingGhShim = shim;
  sharedRiskLandingGhShimRealpath = realpathSync(shim);
  return shim;
}

const standardApiHelperByBin = new Map<string, string>();

function makeExecResult(exitCode: number, stdoutText: string, stderrText = ''): WorkExecResult {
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

function readCurrentBranchFast(cwd: string, env: NodeJS.ProcessEnv): string {
  const dotGit = join(cwd, '.git');
  const st = statSync(dotGit, { throwIfNoEntry: false });
  if (st?.isFile()) {
    try {
      const raw = readFileSync(dotGit, 'utf8').replace(/\r?\n$/, '');
      if (raw.startsWith('gitdir: ')) {
        const gd = resolve(cwd, raw.slice('gitdir: '.length));
        const h = readFileSync(join(gd, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
        if (h.startsWith('ref: refs/heads/')) return h.slice('ref: refs/heads/'.length);
      }
    } catch {}
  } else if (st?.isDirectory()) {
    try {
      const h = readFileSync(join(dotGit, 'HEAD'), 'utf8').replace(/\r?\n$/, '');
      if (h.startsWith('ref: refs/heads/')) return h.slice('ref: refs/heads/'.length);
    } catch {}
  }
  const fastSym = tryExecGitSyncInProcess(cwd, ['symbolic-ref', '--short', 'HEAD'], env);
  return fastSym !== undefined ? fastSym.trim() : 'HEAD';
}

export function tryRunInstalledFakeGhInProcess(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  runCustomApiHelper?: (helperPath: string, helperArgs: readonly string[]) => WorkExecResult | undefined,
): WorkExecResult | undefined {
  if (sharedRiskLandingGhShimRealpath === undefined) return undefined;
  const rawPath = options.env.PATH ?? (process.platform === 'win32' ? options.env.Path : undefined);
  if (!rawPath) return undefined;
  let candidate: string | undefined;
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, 'gh');
    if (statSync(p, { throwIfNoEntry: false }) !== undefined) {
      candidate = p;
      break;
    }
  }
  if (candidate === undefined) return undefined;
  let resolvedCandidate: string;
  try {
    resolvedCandidate = realpathSync(candidate);
  } catch {
    return undefined;
  }
  if (resolvedCandidate !== sharedRiskLandingGhShimRealpath) return undefined;

  const binDir = dirname(candidate);
  const statePath = join(binDir, 'gh-state');
  if (!statSync(statePath, { throwIfNoEntry: false })?.isFile()) {
    return makeExecResult(1, '');
  }
  const stateLines = readFileSync(statePath, 'utf8').split(/\r?\n/);
  const log = stateLines[0] ?? '';
  const head = stateLines[1] ?? '';
  const trunk = stateLines[2] ?? '';
  const pr = stateLines[3] ?? '';
  const apiHelper = join(binDir, 'gh-api.cjs');
  const invokeApiHelper = (): WorkExecResult | undefined => {
    let helperSource = '';
    try {
      helperSource = readFileSync(apiHelper, 'utf8');
    } catch {
      return undefined;
    }
    if (standardApiHelperByBin.get(binDir) === helperSource) {
      const res = requiredCiFixture([...args], { repo: 'org/repo', branch: 'main', head, trunk });
      if (res !== undefined) {
        appendFileSync(log, `${args.slice(0, 2).join(' ')}\n`);
        return makeExecResult(0, JSON.stringify(res));
      }
      appendFileSync(log, `rejected ${JSON.stringify(args.slice(0, 2))}\n`);
      return makeExecResult(1, '');
    }
    return runCustomApiHelper?.(apiHelper, args);
  };

  if (options.env.ADMISSION_LOG) {
    if (args[0] === 'pr' && args[1] === 'merge') {
      appendFileSync(options.env.ADMISSION_LOG, `${args.join(' ')}\n`);
      if (args.join(' ') === `pr merge ${pr} --squash --auto --match-head-commit ${head}`) {
        writeFileSync(join(binDir, 'queued'), '');
        return makeExecResult(0, '');
      }
    }
    if (args[0] === 'repo' && args[1] === 'view') {
      return makeExecResult(0, `{"defaultBranchRef":{"name":"main","target":{"oid":"${trunk}"}},"nameWithOwner":"org/repo"}`);
    }
    if (args[0] === 'api' && args[1] === 'graphql' && args[2] === '--paginate') {
      if (options.env.ADMISSION_MUTATE) writeFileSync(options.env.ADMISSION_MUTATE, '{}');
      if (options.env.ADMISSION_CI === 'missing') {
        return makeExecResult(0, `[{"data":{"repository":{"object":{"oid":"${head}","statusCheckRollup":{"contexts":{"nodes":[],"totalCount":0,"pageInfo":{"hasNextPage":false}}}}}}}]`);
      }
    }
    if (statSync(join(binDir, 'queued'), { throwIfNoEntry: false })?.isFile()) {
      if (args[0] === 'pr' && args[1] === 'view') {
        return makeExecResult(0, `{"state":"OPEN","baseRefName":"main","headRefOid":"${head}"}`);
      }
      if (args[0] === 'api' && args[1] === 'graphql') {
        return makeExecResult(0, `{"data":{"repository":{"pullRequest":{"state":"OPEN","baseRefName":"main","headRefOid":"${head}","mergeQueueEntry":{"state":"QUEUED","headCommit":{"oid":"${head}"}}}}}}`);
      }
    }
  }

  if (args.length >= 2 && args[0] === 'api') {
    if (statSync(join(binDir, 'gh-custom-api'), { throwIfNoEntry: false })?.isFile()) {
      return invokeApiHelper();
    }
    const validHost = (h: string | undefined): boolean =>
      h !== undefined && h !== '' && !h.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(h);
    let hostCount = 0;
    for (const a of args) {
      if (a.startsWith('--hostname=')) return invokeApiHelper();
      if (a === '--hostname') hostCount += 1;
    }
    if (hostCount > 1) return invokeApiHelper();
    if ((args.length === 2 && hostCount === 0) || (args.length === 4 && args[2] === '--hostname' && validHost(args[3]))) {
      if (args[1] === 'repos/org/repo/branches/main') {
        appendFileSync(log, `${args[0]} ${args[1]}\n`);
        return makeExecResult(0, `{"name":"main","commit":{"sha":"${trunk}"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}`);
      }
    }
    if ((args.length === 4 && hostCount === 0) || (args.length === 6 && args[4] === '--hostname' && validHost(args[5]))) {
      if (args[1] === 'repos/org/repo/rules/branches/main?per_page=100' && args[2] === '--paginate' && args[3] === '--slurp') {
        appendFileSync(log, `${args[0]} ${args[1]}\n`);
        return makeExecResult(0, '[[]]');
      }
    }
    if ((args.length === 12 && hostCount === 0) || (args.length === 14 && args[12] === '--hostname' && validHost(args[13]))) {
      if (
        args[1] === 'graphql' && args[2] === '--paginate' && args[3] === '--slurp'
        && args[4] === '-f' && args[6] === '-f' && args[7] === 'owner=org'
        && args[8] === '-f' && args[9] === 'repo=repo' && args[10] === '-f' && args[11] === `oid=${head}`
        && args[5]?.startsWith('query=')
      ) {
        const normQ = args[5].slice('query='.length).trim().split(/[\s]+/).join(' ');
        if (normQ === 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }') {
          appendFileSync(log, `${args[0]} ${args[1]}\n`);
          const ci = options.env.ADMISSION_CI ?? 'SUCCESS';
          return makeExecResult(0, `[{"data":{"repository":{"object":{"oid":"${head}","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"${ci}","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]`);
        }
      }
    }
    if (
      statSync(join(binDir, 'gh-queue-absence'), { throwIfNoEntry: false })?.isFile()
      && args.length === 14 && args[1] === 'graphql' && args[2] === '-f'
      && args[4] === '-f' && args[5] === 'owner=org' && args[6] === '-f' && args[7] === 'name=repo'
      && args[8] === '-f' && args[9] === 'branch=main' && args[10] === '-f' && args[11] === 'qualified=refs/heads/main'
      && args[12] === '--hostname' && args[13] === 'github.com'
      && args[3] === 'query=query($owner:String!,$name:String!,$branch:String!,$qualified:String!){repository(owner:$owner,name:$name){nameWithOwner ref(qualifiedName:$qualified){name target{oid}} mergeQueue(branch:$branch){id}}}'
    ) {
      appendFileSync(log, `${args[0]} ${args[1]}\n`);
      return makeExecResult(0, `{"data":{"repository":{"nameWithOwner":"org/repo","ref":{"name":"main","target":{"oid":"${trunk}"}},"mergeQueue":null}}}`);
    }
    return invokeApiHelper();
  }

  const branch = readCurrentBranchFast(options.cwd, options.env);
  let state = 'OPEN';
  let mergedAt = 'null';
  let mergeCommit = 'null';
  if (statSync(log, { throwIfNoEntry: false })?.isFile()) {
    const lines = readFileSync(log, 'utf8').split(/\r?\n/);
    if (lines.includes('pr merge')) {
      state = 'MERGED';
      mergedAt = '"2026-01-01T06:00:00.000Z"';
      mergeCommit = `{"oid":"${'9'.repeat(40)}"}`;
    }
  }
  const logCall = () => { appendFileSync(log, `${args[0] ?? ''} ${args[1] ?? ''}\n`); };
  if (args.length === 4 && args[0] === 'repo' && args[1] === 'view' && args[2] === '--json' && args[3] === 'defaultBranchRef,nameWithOwner,url') {
    logCall();
    return makeExecResult(0, `{"defaultBranchRef":{"name":"main","target":{"oid":"${trunk}"}},"nameWithOwner":"org/repo","url":"https://github.com/org/repo"}`);
  }
  if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === branch && args[3] === '--json') {
    switch (args[4]) {
      case 'number,state,headRefOid':
        logCall();
        return makeExecResult(0, `{"number":${pr},"state":"${state}","headRefOid":"${head}"}`);
      case 'number,headRefName,baseRefName,headRefOid':
        logCall();
        return makeExecResult(0, `{"number":${pr},"headRefName":"${branch}","baseRefName":"main","headRefOid":"${head}"}`);
      case 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup':
        logCall();
        return makeExecResult(0, `{"number":${pr},"state":"${state}","mergedAt":${mergedAt},"mergeCommit":${mergeCommit},"headRefOid":"${head}","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}`);
    }
  }
  if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === pr && args[3] === '--json') {
    switch (args[4]) {
      case 'state,mergedAt,baseRefName,headRefOid,baseRefOid':
        logCall();
        return makeExecResult(0, `{"number":${pr},"state":"${state}","mergedAt":${mergedAt},"baseRefName":"main","baseRefOid":"${trunk}","headRefOid":"${head}"}`);
      case 'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup':
        logCall();
        return makeExecResult(0, `{"number":${pr},"state":"${state}","mergedAt":${mergedAt},"baseRefName":"main","baseRefOid":"${trunk}","headRefOid":"${head}","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}`);
      case 'state,mergedAt,baseRefName,headRefOid,mergeCommit':
        logCall();
        return makeExecResult(0, `{"number":${pr},"state":"${state}","mergedAt":${mergedAt},"mergeCommit":${mergeCommit},"baseRefName":"main","headRefOid":"${head}"}`);
      case 'state,mergedAt,mergeCommit':
        logCall();
        return makeExecResult(0, `{"state":"${state}","mergedAt":${mergedAt},"mergeCommit":${mergeCommit}}`);
    }
  }
  if (args.length === 6 && args[0] === 'pr' && args[1] === 'merge' && args[2] === pr && args[3] === '--squash' && args[4] === '--match-head-commit' && args[5] === head) {
    logCall();
    return makeExecResult(0, '');
  }
  return invokeApiHelper();
}

export function activateRiskFakeGh(bin: string, logFile: string, headSha: string, trunkSha: string, prNumber: 41 | 42 = 42): void {
  const helperText = `const fs = require('node:fs');
const args = process.argv.slice(2);
const requiredCiFixture = (${requiredCiFixture.toString()});
const res = requiredCiFixture(args, { repo: 'org/repo', branch: 'main', head: ${JSON.stringify(headSha)}, trunk: ${JSON.stringify(trunkSha)} });
if (res !== undefined) {
  fs.appendFileSync(${JSON.stringify(logFile)}, args.slice(0, 2).join(' ') + '\\n');
  process.stdout.write(JSON.stringify(res));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(logFile)}, 'rejected ' + JSON.stringify(args.slice(0, 2)) + '\\n');
process.exit(1);
`;
  writeFileSync(join(bin, 'gh-api.cjs'), helperText);
  standardApiHelperByBin.set(bin, helperText);
  writeFileSync(join(bin, 'gh-state'), `${logFile}\n${headSha}\n${trunkSha}\n${prNumber}\n`);
}

export function installFakeGh(bin: string, logFile: string, headSha: string, trunkSha: string, prNumber: 41 | 42 = 42): void {
  mkdirSync(bin, { recursive: true });
  rmSync(join(bin, 'gh'), { force: true });
  symlinkSync(ensureSharedRiskLandingGhShim(), join(bin, 'gh'));
  activateRiskFakeGh(bin, logFile, headSha, trunkSha, prNumber);
}
