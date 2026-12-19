import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';

export function landingFeature(coveredFiles: string[], probe: string, bug = false) {
  const exercise = `if [ -f "$SVEGA_REPO_ROOT/${probe}" ]; then printf '{"ready":true}'; else printf '{"ready":false}'; exit 1; fi > "$SVEGA_OBSERVED_JSON"`;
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
  return shim;
}

export function activateRiskFakeGh(bin: string, logFile: string, headSha: string, trunkSha: string, prNumber: 41 | 42 = 42): void {
  writeFileSync(join(bin, 'gh-api.cjs'), `const fs = require('node:fs');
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
`);
  writeFileSync(join(bin, 'gh-state'), `${logFile}\n${headSha}\n${trunkSha}\n${prNumber}\n`);
}

export function installFakeGh(bin: string, logFile: string, headSha: string, trunkSha: string, prNumber: 41 | 42 = 42): void {
  mkdirSync(bin, { recursive: true });
  rmSync(join(bin, 'gh'), { force: true });
  symlinkSync(ensureSharedRiskLandingGhShim(), join(bin, 'gh'));
  activateRiskFakeGh(bin, logFile, headSha, trunkSha, prNumber);
}
