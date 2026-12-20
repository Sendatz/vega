import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import { defaultVerdictLedgerPath } from './core/verdict-ledger.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

export const REJECTED = /This change was already rejected\. Modify the change and run checks again\./;

export interface StoredItem {
  readonly id: string;
  readonly stage: string;
  readonly pr?: number;
  readonly binding: { readonly worktreeRoot: string };
}

const fakeGh = `#!/bin/sh
set -eu
PATH="/usr/bin:/bin:\${PATH-}"
nl='
'
tb='	'
simple_json=1
for _a in "$@"; do
  case "$_a" in *\\"*|*\\\\*|*"$nl"*|*"$tb"*) simple_json=0; break ;; esac
done
if [ "$simple_json" = 1 ]; then
  _row='['; _sep=''
  for _a in "$@"; do _row="$_row$_sep\\"$_a\\""; _sep=','; done
  printf '%s]\\n' "$_row" >> "$SVEGA_TEST_GH_LOG"
else
  awk '
function esc(s) {
  gsub(/\\\\/, "\\\\\\\\", s); gsub(/"/, "\\\\\\"", s); gsub(/\\r/, "\\\\r", s); gsub(/\\n/, "\\\\n", s); gsub(/\\t/, "\\\\t", s);
  return "\\"" s "\\"";
}
BEGIN {
  printf "["
  for (i = 1; i < ARGC; i++) printf "%s%s", (i > 1 ? "," : ""), esc(ARGV[i])
  printf "]\\n"
  exit 0
}' "$@" >> "$SVEGA_TEST_GH_LOG"
fi
reject() { printf 'unexpected gh call' >&2; exit 1; }
[ -f "$SVEGA_TEST_GH_BRANCH" ] || reject
IFS= read -r branch < "$SVEGA_TEST_GH_BRANCH" || [ -n "$branch" ]
git_dir=''
common_dir=''
if [ -f .git ]; then
  IFS=' ' read -r _ git_dir < .git || true
  if [ -n "$git_dir" ] && [ -f "$git_dir/commondir" ]; then
    IFS= read -r _cd < "$git_dir/commondir" || [ -n "$_cd" ]
    case "$_cd" in /*) common_dir="$_cd" ;; *) common_dir="$git_dir/$_cd" ;; esac
  else
    common_dir="$git_dir"
  fi
elif [ -d .git ]; then
  git_dir=".git"
  common_dir=".git"
fi
cur_branch=''
head=''
if [ -n "$git_dir" ] && [ -f "$git_dir/HEAD" ]; then
  IFS= read -r _h < "$git_dir/HEAD" || [ -n "$_h" ]
  case "$_h" in
    'ref: refs/heads/'*)
      cur_branch="\${_h#ref: refs/heads/}"
      if [ -f "$common_dir/refs/heads/$cur_branch" ]; then
        IFS= read -r head < "$common_dir/refs/heads/$cur_branch" || [ -n "$head" ]
      fi
      ;;
  esac
fi
[ -n "$cur_branch" ] || cur_branch="$(git symbolic-ref --short HEAD)"
[ "$cur_branch" = "$branch" ] || reject
[ -n "$head" ] || head="$(git rev-parse HEAD)"
trunk=''
if [ -n "$common_dir" ] && [ -f "$common_dir/refs/heads/main" ]; then
  IFS= read -r trunk < "$common_dir/refs/heads/main" || [ -n "$trunk" ]
fi
[ -n "$trunk" ] || trunk="$(git rev-parse refs/heads/main)"
has_linked=0
linked=''
if [ -f "$SVEGA_TEST_GH_NUMBER" ]; then
  has_linked=1
  IFS= read -r linked < "$SVEGA_TEST_GH_NUMBER" || [ -n "$linked" ]
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = "$branch" ] && [ "$4" = --json ]; then
  if [ "$5" = 'number,state,headRefOid' ] || [ "$5" = 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup' ]; then
    if [ "$has_linked" = 0 ]; then
      printf 'no pull requests found' >&2
      exit 1
    fi
    printf '{"number":%s,"state":"OPEN","headRefOid":"%s","mergedAt":null,"mergeCommit":null,"statusCheckRollup":[]}' "$linked" "$head"
    exit 0
  fi
fi
[ "$linked" = 42 ] || [ "$linked" = 43 ] || reject
if [ "$1" = api ]; then
  if [ "$#" -eq 4 ] && [ "$2" = 'repos/lab/repo/branches/main' ] && [ "$3" = --hostname ] && [ "$4" = github.com ]; then
    printf '{"name":"main","commit":{"sha":"%s"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}' "$trunk"
    exit 0
  fi
  if [ "$#" -eq 6 ] && [ "$2" = 'repos/lab/repo/rules/branches/main?per_page=100' ] && [ "$3" = --paginate ] && [ "$4" = --slurp ] && [ "$5" = --hostname ] && [ "$6" = github.com ]; then
    printf '[[]]'
    exit 0
  fi
  if [ "$#" -eq 14 ] && [ "$2" = graphql ] && [ "$3" = --paginate ] && [ "$4" = --slurp ] && [ "$5" = -f ] && [ "$7" = -f ] && [ "$8" = 'owner=lab' ] && [ "$9" = -f ] && [ "\${10}" = 'repo=repo' ] && [ "\${11}" = -f ] && [ "\${12}" = "oid=$head" ] && [ "\${13}" = --hostname ] && [ "\${14}" = github.com ]; then
    printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]' "$head"
    exit 0
  fi
  reject
fi
if [ "$#" -eq 4 ] && [ "$1" = repo ] && [ "$2" = view ] && [ "$3" = --json ] && [ "$4" = 'defaultBranchRef,nameWithOwner,url' ]; then
  printf '{"defaultBranchRef":{"name":"main","target":{"oid":"%s"}},"nameWithOwner":"lab/repo","url":"https://github.com/lab/repo"}' "$trunk"
  exit 0
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = "$linked" ] && [ "$4" = --json ] && [ "$5" = 'state,mergedAt,baseRefName,headRefOid,baseRefOid' ]; then
  printf '{"state":"OPEN","mergedAt":null,"baseRefName":"main","headRefOid":"%s","baseRefOid":"%s"}' "$head" "$trunk"
  exit 0
fi
reject
`;

const shimDir = mkdtempSync(join(tmpdir(), 'svega-review-standalone-gh-'));
process.once('exit', () => {
  try { rmSync(shimDir, { recursive: true, force: true }); } catch {}
});
const sharedGh = join(shimDir, 'gh');
writeFileSync(sharedGh, fakeGh, { mode: 0o755 });

export async function standaloneFixture(t: TestContext) {
  const fx = makeFixture(t, { 'app.js': "export const admission = 'initial';\n" });
  const bin = join(fx.root, 'fake-bin');
  const numberPath = join(fx.root, 'pr-number');
  const branchPath = join(fx.root, 'pr-branch');
  const logPath = join(fx.root, 'gh-calls');
  mkdirSync(bin);
  symlinkSync(sharedGh, join(bin, 'gh'));
  const offline = envWithoutGh(fx.env, fx.root);
  const env = {
    ...offline, SVEGA_TEST_GH_NUMBER: numberPath, SVEGA_TEST_GH_BRANCH: branchPath, SVEGA_TEST_GH_LOG: logPath,
    PATH: [bin, join(fx.root, 'no-gh-bin'), dirname(process.execPath)].join(delimiter) };

  const run = (...args: string[]) => fx.run(args, { env });
  const succeed = async (...args: string[]) => {
    const result = await run(...args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result;
  };

  await succeed('task', 'add', 'Admit verified work', '--change', '--owner', 'builder');
  await succeed(
    'task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '--test-reporter=tap',
    '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import test from 'node:test';
      test('app.js exports a legal admission value', async () => {
        const { admission } = await import('./app.js');
        assert.ok(['initial', 'rejected-a', 'rejected-b', 'corrected-c'].includes(admission), String(admission));
      });
    `,
  );
  const workPath = defaultWorkStorePath(fx.stateDir());
  const ledgerPath = defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() });
  const item = (): StoredItem => {
    const store = JSON.parse(readFileSync(workPath, 'utf8')) as { readonly items: readonly StoredItem[] };
    const stored = store.items[0];
    assert.ok(stored);
    return stored;
  };
  const worktree = item().binding.worktreeRoot;
  const branch = fx.git(worktree, 'symbolic-ref', '--short', 'HEAD');
  writeFileSync(branchPath, branch);

  const commit = (value: string) => {
    writeFileSync(join(worktree, 'app.js'), `export const admission = '${value}';\n`);
    fx.git(worktree, 'add', 'app.js');
    fx.git(worktree, 'commit', '-m', `set admission ${value}`);
    return { headSha: fx.git(worktree, 'rev-parse', 'HEAD'), treeSha: fx.git(worktree, 'rev-parse', 'HEAD^{tree}') };
  };
  const review = (prRef: string, decision: 'pass' | 'fail') => fx.run([
    'pr', 'record-review', '--pr', prRef, '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', decision, '--summary', `admission ${decision}`, '--evidence', 'exercised the reviewed head',
  ], { cwd: worktree, env });
  const approveTask = async () => {
    await succeed('task', 'run-checks', 'task-1');
    await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'exercised admission');
    assert.equal(item().stage, 'review-passed');
  };
  const link = (pr: number) => writeFileSync(numberPath, String(pr));
  const persistLink = (pr: number) => {
    const store = JSON.parse(readFileSync(workPath, 'utf8')) as { readonly items: readonly StoredItem[] };
    writeFileSync(workPath, JSON.stringify({ ...store, items: store.items.map((entry) => ({ ...entry, pr })) }));
  };
  const ghCalls = (): string[][] => existsSync(logPath)
    ? readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[])
    : [];

  let seen = 0;
  const newGhCalls = () => {
    const calls = ghCalls().slice(seen);
    seen += calls.length;
    return calls;
  };
  const branchRead = ['pr', 'view', branch, '--json', 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup'];
  const assertMergeReads = (pr: string, headSha: string) => {
    const calls = newGhCalls();
    const query = calls.at(-1)?.[5] ?? '';
    assert.match(query, /^query=query\(/);
    const host = ['--hostname', 'github.com'];
    assert.deepEqual(calls, [
      branchRead,
      ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'],
      ['pr', 'view', pr, '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid'],
      ['api', 'repos/lab/repo/branches/main', ...host],
      ['api', 'repos/lab/repo/rules/branches/main?per_page=100', '--paginate', '--slurp', ...host],
      ['api', 'graphql', '--paginate', '--slurp', '-f', query, '-f', 'owner=lab', '-f', 'repo=repo',
        '-f', `oid=${headSha}`, ...host],
    ]);
  };

  return { run, succeed, item, commit, review, approveTask, link, persistLink, newGhCalls, branchRead, assertMergeReads, workPath, ledgerPath };
}
