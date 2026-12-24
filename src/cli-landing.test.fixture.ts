import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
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

export const repositoryQueueQuery = 'query=query($owner:String!,$name:String!,$branch:String!,$qualified:String!){repository(owner:$owner,name:$name){nameWithOwner ref(qualifiedName:$qualified){name target{oid}} mergeQueue(branch:$branch){id}}}';

let sharedRiskLandingGhShimRealpath: string | undefined;

export function registerSharedRiskLandingGhShim(shim: string): void {
  sharedRiskLandingGhShimRealpath = realpathSync(shim);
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
      && (args.length === 12 || (args.length === 14 && args[12] === '--hostname' && args[13] === 'github.com'))
      && args[1] === 'graphql' && args[2] === '-f'
      && args[4] === '-f' && args[5] === 'owner=org' && args[6] === '-f' && args[7] === 'name=repo'
      && args[8] === '-f' && args[9] === 'branch=main' && args[10] === '-f' && args[11] === 'qualified=refs/heads/main'
      && args[3] === repositoryQueueQuery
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
