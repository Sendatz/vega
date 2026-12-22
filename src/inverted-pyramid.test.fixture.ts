import { evalSimpleGhShimInProcess, initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';

import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { copyFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { delimiter, join } from 'node:path';

import type { TestContext } from 'node:test';

import { tryCommitAllLooseSync, tryExecGitSyncInProcess, tryResolveLooseHeadSync } from './core/git.js';

import { requiredCiFixture } from './core/required-ci.test.fixture.js';

export function fixture(
  t: TestContext,
  options: {
    readonly commandExecutor?: NonNullable<Parameters<typeof runCliInProcess>[1]>['commandExecutor'];
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'svega-pyramid-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const cache = join(root, 'cache');
  const gitConfig = join(root, 'gitconfig');
  writeFileSync(gitConfig, '');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(root, 'home'), SVEGA_CACHE_DIR: cache,
    XDG_CONFIG_HOME: join(root, 'config'), GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
  mkdirSync(cwd);
  initCommittedGitRepo(cwd, {}, 'Initial commit');
  const main = checkout(cwd);

  function checkout(cwd: string, processEnv = env) {
    const git = (...args: string[]) => {
      const fast = tryExecGitSyncInProcess(cwd, args, processEnv);
      if (fast !== undefined) return fast.trim();
      return execFileSync('git', args, { cwd, env: processEnv, encoding: 'utf8', stdio: 'pipe' }).trim();
    };

    async function cli(...args: string[]) {
      return runCliInProcess(['--cwd', cwd, ...args], {
        cwd,
        env: processEnv,
        ...(options.commandExecutor === undefined ? {} : { commandExecutor: options.commandExecutor }),
      });
    }

    async function json(args: readonly string[], code = 0): Promise<unknown> {
      const result = await cli(...args, '--json');
      assert.equal(result.status, code, result.stderr || result.stdout);
      return JSON.parse(result.stdout);
    }

    function commit(file: string, contents: string, message: string) {
      writeFileSync(join(cwd, file), contents);
      const fast = tryCommitAllLooseSync(cwd, { message });
      if (fast !== undefined) return fast;
      git('add', '--', file);
      git('commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    }

    return { cwd, git, cli, json, commit };
  }

  return { root, cache, env, checkout, ...main };
}

let sharedPreviewGhShimPath: string | undefined;

function getSharedPreviewGhShim(): string {
  if (sharedPreviewGhShimPath !== undefined) return sharedPreviewGhShimPath;
  const dir = mkdtempSync(join(tmpdir(), 'svega-pyramid-gh-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const shim = join(dir, 'gh');
  writeFileSync(shim, `#!/bin/sh
set -eu
bin_dir="\${0%/*}"
read -r expected_pr < "$bin_dir/expected-pr" || [ -n "$expected_pr" ]
if [ -d .git ]; then gd=.git; cd=.git
elif [ -f .git ]; then
  IFS=' ' read -r _ rawgd < .git || [ -n "$rawgd" ]
  gd="$rawgd"
  if [ -f "$rawgd/commondir" ]; then read -r c < "$rawgd/commondir" || [ -n "$c" ]; cd="$rawgd/$c"; else cd="$rawgd"; fi
else gd=''; cd=''; fi
head=''
if [ -n "$gd" ] && [ -f "$gd/HEAD" ]; then
  read -r h < "$gd/HEAD" || [ -n "$h" ]
  case "$h" in
    'ref: '*) r="\${h#ref: }"; if [ -f "$cd/$r" ]; then read -r head < "$cd/$r" || [ -n "$head" ]; fi ;;
    *) head="$h" ;;
  esac
fi
[ -n "$head" ] || head="$(git rev-parse HEAD)"
if [ -n "$cd" ] && [ -f "$cd/refs/heads/main" ]; then read -r trunk < "$cd/refs/heads/main" || [ -n "$trunk" ]; else trunk="$(git rev-parse refs/heads/main)"; fi
if [ "$#" -eq 4 ] && [ "$1" = repo ] && [ "$2" = view ] && [ "$3" = --json ] && [ "$4" = 'defaultBranchRef,nameWithOwner,url' ]; then
  printf '{"defaultBranchRef":{"name":"main","target":{"oid":"%s"}},"nameWithOwner":"example/repo"}\\n' "$trunk"
  exit 0
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = "$expected_pr" ] && [ "$4" = --json ] && [ "$5" = 'state,mergedAt,baseRefName,headRefOid,baseRefOid' ]; then
  printf '{"state":"OPEN","mergedAt":null,"baseRefName":"main","headRefOid":"%s","baseRefOid":"%s"}\\n' "$head" "$trunk"
  exit 0
fi
if [ "$#" -ge 2 ] && [ "$1" = api ]; then
  for a in "$@"; do case "$a" in --hostname|--hostname=*) echo "Unexpected gh invocation: $*" >&2; exit 1 ;; esac; done
  if [ "$#" -eq 2 ] && [ "$2" = 'repos/example/repo/branches/main' ]; then
    printf '{"name":"main","commit":{"sha":"%s"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}\\n' "$trunk"
    exit 0
  fi
  if [ "$#" -eq 4 ] && [ "$2" = 'repos/example/repo/rules/branches/main?per_page=100' ] && [ "$3" = --paginate ] && [ "$4" = --slurp ]; then
    printf '[[]]\\n'
    exit 0
  fi
  if [ "$#" -eq 12 ] && [ "$2" = graphql ] && [ "$3" = --paginate ] && [ "$4" = --slurp ] && [ "$5" = -f ] && [ "$7" = -f ] && [ "$8" = 'owner=example' ] && [ "$9" = -f ] && [ "\${10}" = 'repo=repo' ] && [ "\${11}" = -f ] && [ "\${12}" = "oid=$head" ]; then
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
          printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]\\n' "$head"
          exit 0
        fi
        ;;
    esac
  fi
fi
echo "Unexpected gh invocation: $*" >&2
exit 1
`, { mode: 0o755 });
  sharedPreviewGhShimPath = shim;
  return shim;
}

export async function previewLanding(main: ReturnType<typeof fixture>, worktree: { readonly cwd: string }, pr: '41' | '42') {
  const bin = join(main.root, 'preview-gh');
  mkdirSync(bin, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...main.env, PATH: [bin, main.env.PATH ?? main.env.Path ?? ''].join(delimiter) };
  if (process.platform === 'win32') {
    const gh = `
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { writeSync } = require('node:fs');
const { basename } = require('node:path');
const requiredCiFixture = ${requiredCiFixture.toString()};

function runGh(args) {
  const rev = (ref) => execFileSync('git', ['rev-parse', ref], { cwd: process.cwd(), encoding: 'utf8' }).trim();
  const head = rev('HEAD');
  const trunk = rev('refs/heads/main');
  const respond = (value) => writeSync(1, JSON.stringify(value) + '\\n');
  const command = JSON.stringify(args);
  if (command === JSON.stringify(['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'])) {
    respond({ defaultBranchRef: { name: 'main', target: { oid: trunk } }, nameWithOwner: 'example/repo' });
    return;
  }
  if (command === JSON.stringify(['pr', 'view', '${pr}', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid'])) {
    respond({ state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: head, baseRefOid: trunk });
    return;
  }
  const requiredCi = args[0] === 'api' && !args.includes('--hostname')
    ? requiredCiFixture(args, { repo: 'example/repo', branch: 'main', trunk, head })
    : undefined;
  assert.notEqual(requiredCi, undefined, 'Unexpected gh invocation: ' + args.join(' '));
  respond(requiredCi);
}
`;
    copyFileSync(process.execPath, join(bin, 'gh.exe'));
    const preload = join(bin, 'gh.cjs');
    writeFileSync(preload, gh + `
if (basename(process.execPath).toLowerCase() === 'gh.exe') {
  runGh(process.argv.slice(1));
  process.exit(0);
}
`);
    env.NODE_OPTIONS = [env.NODE_OPTIONS, '--require ' + JSON.stringify(preload)].filter(Boolean).join(' ');
  } else {
    writeFileSync(join(bin, 'expected-pr'), `${pr}\n`);
    const ghTarget = join(bin, 'gh');
    rmSync(ghTarget, { force: true });
    symlinkSync(getSharedPreviewGhShim(), ghTarget);
  }
  const preview = main.checkout(worktree.cwd, env);
  const read = (number: string, ...extra: string[]) => {
    const ghArgs = ['pr', 'view', number, '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid', ...extra];
    if (process.platform !== 'win32') {
      const fast = evalSimpleGhShimInProcess(bin, ghArgs, preview.cwd, env);
      if (fast.status !== 0) throw new Error(fast.stderr);
      return fast.stdout;
    }
    return execFileSync('gh', ghArgs, { cwd: preview.cwd, env, encoding: 'utf8', stdio: 'pipe' });
  };
  assert.partialDeepStrictEqual(JSON.parse(read(pr)), {
    headRefOid: tryResolveLooseHeadSync(preview.cwd) ?? preview.git('rev-parse', 'HEAD'),
    baseRefOid: preview.git('rev-parse', 'refs/heads/main'),
  });
  assert.throws(() => read(pr === '41' ? '42' : '41'), /Unexpected gh invocation/);
  assert.throws(() => read(pr, '--repo', 'wrong/repo'), /Unexpected gh invocation/);
  return preview.json(['land', 'check', '--pr', pr]);
}

export function recordArgs(pr: string) {
  return ['verdict', 'record', '--pr', pr, '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', 'Independent review', '--evidence', 'test run'];
}
