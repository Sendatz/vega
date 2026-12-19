import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { makeFixture, type RepoFixture } from './work-cli.test.fixture.js';

const SPELLINGS = [['pr', 'check-merge'], ['land', 'check']] as const;
const STALE = 'c'.repeat(40);

interface Scenario {
  readonly required?: boolean;
  readonly conclusion?: string;
  readonly pending?: boolean;
  readonly emptyRuns?: boolean;
  readonly runHead?: string;
  readonly prHead?: string;
  readonly repoReadable?: boolean;
  readonly runsReadable?: boolean;
}

interface Case extends Scenario {
  readonly name: string;
  readonly hold?: { readonly kind: string; readonly checks?: readonly string[] };
}

const CASES: readonly Case[] = [
  { name: 'required success' },
  { name: 'explicitly no required checks', required: false },
  { name: 'missing run', emptyRuns: true, hold: { kind: 'ci-unconfirmed', checks: ['unit'] } },
  { name: 'cancelled run', conclusion: 'CANCELLED', hold: { kind: 'ci-unconfirmed', checks: ['unit'] } },
  { name: 'failed run', conclusion: 'FAILURE', hold: { kind: 'ci-failed', checks: ['unit'] } },
  { name: 'pending run', pending: true, hold: { kind: 'ci-pending', checks: ['unit'] } },
  { name: 'runs for another commit', runHead: STALE, hold: { kind: 'ci-unreadable' } },
  { name: 'PR head moved', prHead: STALE, hold: { kind: 'ci-unreadable' } },
  { name: 'unreadable repository', repoReadable: false, hold: { kind: 'ci-unreadable' } },
  { name: 'unreadable runs', runsReadable: false, hold: { kind: 'ci-unreadable' } },
];

let sharedPreviewGhShim: string | undefined;

function getSharedPreviewGhShim(): string {
  if (sharedPreviewGhShim !== undefined) return sharedPreviewGhShim;
  const tmp = mkdtempSync(join(tmpdir(), 'svega-pr-preview-gh-'));
  process.once('exit', () => {
    try { rmSync(tmp, { recursive: true, force: true }); } catch {}
  });
  const shim = join(tmp, 'gh');
  writeFileSync(shim, `#!/bin/sh
set -eu
PATH="/usr/bin:/bin:\${PATH-}"
dir="\${0%/*}"
emit_file() {
  IFS= read -r _out < "$1" || [ -n "$_out" ]
  printf '%s' "$_out"
}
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
  printf '%s]\\n' "$_row" >> "$dir/calls.jsonl"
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
}' "$@" >> "$dir/calls.jsonl"
fi
if [ "\${1-}" = repo ] && [ "\${2-}" = view ]; then
  [ ! -f "$dir/repo.fail" ] || { printf 'unavailable' >&2; exit 1; }
  emit_file "$dir/repo.out"
  exit 0
fi
if [ "\${1-}" = pr ] && [ "\${2-}" = view ]; then
  emit_file "$dir/pr.out"
  exit 0
fi
if [ "\${1-}" = api ]; then
  case "\${2-}" in
    graphql)
      [ ! -f "$dir/runs.fail" ] || { printf 'unavailable' >&2; exit 1; }
      emit_file "$dir/resp_graphql.out"
      exit 0 ;;
    'repos/org/repo/branches/main') emit_file "$dir/resp_branch.out"; exit 0 ;;
    'repos/org/repo/rules/branches/main?per_page=100') emit_file "$dir/resp_rules.out"; exit 0 ;;
  esac
fi
printf 'unavailable or unexpected: %s' "$*" >&2
exit 1
`, { mode: 0o755 });
  sharedPreviewGhShim = shim;
  return shim;
}

const QUERY = 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }';

interface Contexts { nodes: Record<string, unknown>[]; totalCount: number }
interface RunsPage { data: { repository: { object: { oid: string; statusCheckRollup: { contexts: Contexts } } } } }

function fakeGh(fx: RepoFixture, trunk: string, head: string) {
  const bin = join(fx.root, 'gh-bin');
  const calls = join(bin, 'calls.jsonl');
  mkdirSync(bin, { recursive: true });
  const scriptPath = join(bin, 'gh');
  rmSync(scriptPath, { force: true });
  symlinkSync(getSharedPreviewGhShim(), scriptPath);
  const runArgs = ['api', 'graphql', '--paginate', '--slurp', '-f', `query=${QUERY}`, '-f', 'owner=org', '-f', 'repo=repo', '-f', `oid=${head}`];
  const input = (scenario: Scenario) => ({
    repo: 'org/repo', branch: 'main', trunk, head,
    ...(scenario.conclusion === undefined ? {} : { conclusion: scenario.conclusion }),
  });
  return {
    env: (scenario: Scenario): NodeJS.ProcessEnv => {
      const fixture = input(scenario);
      const branch = scenario.required === false
        ? { name: 'main', commit: { sha: trunk }, protection: { required_status_checks: { contexts: [], checks: [] } } }
        : requiredCiFixture(['api', 'repos/org/repo/branches/main'], fixture);
      const runs = structuredClone(requiredCiFixture(runArgs, fixture)) as RunsPage[];
      const first = runs[0];
      if (first !== undefined) {
        const object = first.data.repository.object;
        const contexts = object.statusCheckRollup.contexts;
        if (scenario.runHead !== undefined) object.oid = scenario.runHead;
        if (scenario.emptyRuns === true) { contexts.nodes = []; contexts.totalCount = 0; }
        const node = contexts.nodes[0];
        if (scenario.pending === true && node !== undefined) { node.status = 'IN_PROGRESS'; node.conclusion = null; }
      }
      writeFileSync(join(bin, 'repo.out'), JSON.stringify({
        defaultBranchRef: { name: 'main', target: { oid: trunk } }, nameWithOwner: 'org/repo', url: 'https://github.com/org/repo',
      }));
      writeFileSync(join(bin, 'pr.out'), JSON.stringify({
        state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: scenario.prHead ?? head, baseRefOid: trunk,
      }));
      writeFileSync(join(bin, 'resp_branch.out'), JSON.stringify(branch));
      writeFileSync(join(bin, 'resp_rules.out'), JSON.stringify(requiredCiFixture(['api', 'repos/org/repo/rules/branches/main?per_page=100', '--paginate', '--slurp'], fixture)));
      writeFileSync(join(bin, 'resp_graphql.out'), JSON.stringify(runs));
      rmSync(join(bin, 'repo.fail'), { force: true });
      rmSync(join(bin, 'runs.fail'), { force: true });
      if (scenario.repoReadable === false) writeFileSync(join(bin, 'repo.fail'), '1');
      if (scenario.runsReadable === false) writeFileSync(join(bin, 'runs.fail'), '1');
      writeFileSync(calls, '');
      return { ...fx.env, PATH: `${bin}${delimiter}${fx.env.PATH ?? ''}` };
    },
    calls: () => readFileSync(calls, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]),
  };
}

function snapshot(root: string): string {
  return readdirSync(root, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name)).map((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? `${entry.name}/${snapshot(path)}` : `${entry.name}:${readFileSync(path).toString('base64')}`;
  }).join('\n');
}

async function reviewed(t: test.TestContext, prRef: string) {
  const fx = makeFixture(t, { 'app.js': 'export const value = 1;\n' });
  fx.git(fx.repo, 'checkout', '-b', 'topic');
  writeFileSync(join(fx.repo, 'app.js'), 'export const value = 2;\n');
  fx.git(fx.repo, 'commit', '-am', 'change value');
  const record = await fx.run(['verdict', 'record', '--pr', prRef, '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', 'Verified expected result', '--evidence', 'Value checked at the committed head']);
  assert.equal(record.code, 0, record.stderr);
  const gh = fakeGh(fx, fx.git(fx.repo, 'rev-parse', 'main'), fx.git(fx.repo, 'rev-parse', 'HEAD'));
  return { fx, gh };
}

function assertReadOnly(calls: readonly string[][]): void {
  assert.ok(calls.every(call => call[0] === 'api' || (call[1] === 'view' && (call[0] === 'repo' || call[0] === 'pr'))),
    JSON.stringify(calls));
  assert.ok(calls.every(call => !call.includes('--method') && !call.includes('--input')), JSON.stringify(calls));
}

test('pr check-merge and land check recommend a full merge only with confirmed required CI', async (t) => {
  const { fx, gh } = await reviewed(t, '42');
  const before = snapshot(fx.stateDir());
  for (const scenario of CASES) {
    for (const spelling of SPELLINGS) {
      const label = `${scenario.name}: ${spelling.join(' ')}`;
      const env = gh.env(scenario);
      const json = await fx.run([...spelling, '--pr', '42', '--json'], { env });
      assert.equal(json.code, scenario.hold === undefined ? 0 : 1, `${label}: ${json.stdout}${json.stderr}`);
      const out = JSON.parse(json.stdout) as {
        action: string; impact?: unknown; reasons: string[];
        hold?: { kind: string; reason?: string; checks?: string[] };
      };
      assert.equal(out.action, scenario.hold === undefined ? 'merge' : 'hold-required-ci', label);
      assert.equal(out.impact, undefined, label);
      assert.ok(Array.isArray(out.reasons), label);
      assert.equal(out.hold?.kind, scenario.hold?.kind, label);
      assert.deepEqual(out.hold?.checks, scenario.hold?.checks, label);
      assertReadOnly(gh.calls());

      const text = await fx.run([...spelling, '--pr', '42'], { env });
      assert.equal(text.code, json.code, `${label}: ${text.stderr}`);
      if (scenario.hold === undefined) {
        assert.match(text.stdout, /^Trunk impact: merge$/m, label);
      } else {
        assert.match(text.stdout, /^Trunk impact: hold-required-ci$/m, label);
        assert.doesNotMatch(text.stdout, /Trunk impact: merge|pr merge|land merge|task merge/, label);
        assert.match(text.stdout, /^Required CI: /m, label);
        for (const check of scenario.hold.checks ?? []) assert.ok(text.stdout.includes(check), label);
        if (out.hold?.reason !== undefined) assert.ok(text.stdout.includes(out.hold.reason), label);
      }
      assertReadOnly(gh.calls());
      assert.equal(snapshot(fx.stateDir()), before, `${label}: state changed`);
      assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '', `${label}: worktree changed`);
    }
  }
});

test('full previews never advise a merge for a PR reference that is not a positive safe decimal', async (t) => {
  const { fx, gh } = await reviewed(t, '42abc');
  for (const prRef of ['0', '1e3', '9007199254740993', 'topic']) {
    const record = await fx.run(['verdict', 'record', '--pr', prRef, '--owner', 'builder', '--verifier', 'reviewer',
      '--decision', 'pass', '--summary', 'Verified expected result', '--evidence', 'Value checked at the committed head']);
    assert.equal(record.code, 0, record.stderr);
  }
  for (const prRef of ['42abc', '0', '1e3', '9007199254740993', 'topic']) {
    for (const spelling of SPELLINGS) {
      const label = `${prRef}: ${spelling.join(' ')}`;
      const env = gh.env({});
      const json = await fx.run([...spelling, '--pr', prRef, '--json'], { env });
      assert.equal(json.code, 1, `${label}: ${json.stdout}${json.stderr}`);
      assert.partialDeepStrictEqual(JSON.parse(json.stdout), { action: 'hold-required-ci', hold: { kind: 'ci-unreadable' } });
      const text = await fx.run([...spelling, '--pr', prRef], { env });
      assert.equal(text.code, 1, label);
      assert.doesNotMatch(text.stdout, /Trunk impact: merge/, label);
      assert.deepEqual(gh.calls(), [], label);
    }
  }
});

test('missing verdicts, dependent reviews, and other impacts do not read required CI', async (t) => {
  const { fx, gh } = await reviewed(t, '42');
  const env = gh.env({ repoReadable: false });
  for (const spelling of SPELLINGS) {
    const missing = await fx.run([...spelling, '--pr', '43', '--json'], { env });
    assert.equal(missing.code, 1, missing.stderr);
    assert.partialDeepStrictEqual(JSON.parse(missing.stdout), { action: 'blocked-no-verdict' });
    const stack = await fx.run([...spelling, '--pr', '42', '--stacked'], { env });
    assert.equal(stack.code, 0, stack.stderr);
    assert.match(stack.stdout, /^Review valid for dependent PR\.\nTrunk impact: merge$/m);
  }
  fx.git(fx.repo, 'checkout', 'main');
  writeFileSync(join(fx.repo, 'app.js'), 'export const value = 3;\n');
  fx.git(fx.repo, 'commit', '-am', 'advance trunk');
  fx.git(fx.repo, 'checkout', 'topic');
  for (const spelling of SPELLINGS) {
    const moved = await fx.run([...spelling, '--pr', '42', '--json'], { env });
    assert.equal(moved.code, 1, moved.stderr);
    assert.partialDeepStrictEqual(JSON.parse(moved.stdout), { action: 'rebase-required' });
  }
  assert.deepEqual(gh.calls(), []);
});
