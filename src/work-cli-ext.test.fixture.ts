import { createHash } from 'node:crypto';

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { delimiter, join } from 'node:path';

import { requiredCiFixture } from './core/required-ci.test.fixture.js';

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

export const lastNonEmptyLine = (s: string): string => s.trimEnd().split('\n').filter((l) => l.trim().length > 0).at(-1) ?? '';

let sharedWorkCliGhShim: string | undefined;

function getSharedWorkCliGhShim(): string {
  if (sharedWorkCliGhShim !== undefined) return sharedWorkCliGhShim;
  const dir = mkdtempSync(join(tmpdir(), 'svega-work-cli-gh-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const shim = join(dir, 'gh');
  writeFileSync(shim, `#!/bin/sh
set -eu
PATH="/usr/bin:/bin:\${PATH-}"
bin_dir="\${0%/*}"
flag_file="$bin_dir/merged.flag"
api_helper="$bin_dir/gh-api.cjs"
{
  read -r mode || [ -n "$mode" ]
  read -r branch || [ -n "$branch" ]
  read -r head || [ -n "$head" ]
  read -r trunk || [ -n "$trunk" ]
} < "$bin_dir/gh-state"
if [ "$#" -ge 2 ] && [ "$1" = api ]; then
  for a in "$@"; do
    case "$a" in --hostname|--hostname=*) exec '${process.execPath}' "$api_helper" "$@" ;; esac
  done
  if [ "$#" -eq 2 ] && [ "$2" = 'repos/org/repo/branches/main' ]; then
    printf '{"name":"main","commit":{"sha":"%s"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}' "$trunk"
    exit 0
  fi
  if [ "$#" -eq 4 ] && [ "$2" = 'repos/org/repo/rules/branches/main?per_page=100' ] && [ "$3" = --paginate ] && [ "$4" = --slurp ]; then
    printf '[[]]'
    exit 0
  fi
  if [ "$#" -eq 12 ] && [ "$2" = graphql ] && [ "$3" = --paginate ] && [ "$4" = --slurp ] && [ "$5" = -f ] && [ "$7" = -f ] && [ "$8" = 'owner=org' ] && [ "$9" = -f ] && [ "\${10}" = 'repo=repo' ] && [ "\${11}" = -f ] && [ "\${12}" = "oid=$head" ]; then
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
          printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]' "$head"
          exit 0
        fi
        ;;
    esac
  fi
  printf 'unexpected gh args: %s' "$*" >&2
  exit 1
fi
if [ "$#" -ge 2 ] && [ "$1" = repo ] && [ "$2" = view ]; then
  printf '{"defaultBranchRef":{"name":"main","target":{"oid":"%s"}},"nameWithOwner":"org/repo","url":"https://github.com/org/repo"}' "$trunk"
  exit 0
fi
if [ "$#" -ge 2 ] && [ "$1" = pr ] && [ "$2" = merge ]; then
  printf '1' > "$flag_file"
  exit 0
fi
if [ "$#" -ge 2 ] && [ "$1" = pr ] && [ "$2" = view ]; then
  target="\${3-}"
  if [ "$target" != 42 ] && [ "$target" != "$branch" ]; then
    printf 'no pull requests found' >&2
    exit 1
  fi
  if [ -f "$flag_file" ] && [ "$mode" = merged ]; then
    printf '{"number":42,"state":"MERGED","baseRefName":"main","baseRefOid":"%s","headRefOid":"%s","mergedAt":"2026-01-01T06:00:00.000Z","mergeCommit":{"oid":"${'9'.repeat(40)}"},"statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}' "$trunk" "$head"
  else
    printf '{"number":42,"state":"OPEN","baseRefName":"main","baseRefOid":"%s","headRefOid":"%s","mergedAt":null,"mergeCommit":null,"statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}' "$trunk" "$head"
  fi
  exit 0
fi
printf 'unexpected gh args: %s' "$*" >&2
exit 1
`, { mode: 0o755 });
  sharedWorkCliGhShim = shim;
  return shim;
}

export function withPath(env: NodeJS.ProcessEnv, bin: string): NodeJS.ProcessEnv {
  return { ...env, PATH: `${bin}${delimiter}${env.PATH ?? ''}` };
}

export function makeFakeGhDir(root: string, behavior: 'merged' | 'open-after-merge', branch: string, headSha: string, trunkSha: string): string {
  const binDir = join(root, `fake-bin-${behavior}`);
  mkdirSync(binDir, { recursive: true });
  const apiHelper = join(binDir, 'gh-api.cjs');
  const scriptPath = join(binDir, 'gh');
  writeFileSync(apiHelper, `const args = process.argv.slice(2);
const requiredCiFixture = (${requiredCiFixture.toString()});
const res = requiredCiFixture(args, { repo: 'org/repo', branch: 'main', head: ${JSON.stringify(headSha)}, trunk: ${JSON.stringify(trunkSha)} });
if (res !== undefined) { process.stdout.write(JSON.stringify(res)); process.exit(0); }
process.stderr.write('unexpected gh args: ' + args.join(' '));
process.exit(1);
`);
  writeFileSync(join(binDir, 'gh-state'), `${behavior}\n${branch}\n${headSha}\n${trunkSha}\n`);
  rmSync(scriptPath, { force: true });
  symlinkSync(getSharedWorkCliGhShim(), scriptPath);
  return binDir;
}
