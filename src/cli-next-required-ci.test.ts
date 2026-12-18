import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { makeFixture } from './work-cli.test.fixture.js';

const SHA = /^[0-9a-f]{40}$/;
const APP_PROBE = `import test from 'node:test';
import assert from 'node:assert/strict';
test('app.js exports a positive integer value', async () => {
  const { value } = await import('./app.js');
  assert.ok(Number.isSafeInteger(value) && value > 0);
});`;

interface Scenario {
  readonly name: string;
  readonly required?: boolean;
  readonly repoReadable?: boolean;
  readonly prReadable?: boolean;
  readonly branchReadable?: boolean;
  readonly runsReadable?: boolean;
  readonly emptyRuns?: boolean;
  readonly runHead?: string;
  readonly appId?: number;
  readonly conclusion?: string;
  readonly expectedCommand: boolean;
  readonly expectedCheckCalls: number;
  readonly expectedReason?: string;
  readonly expectedNext?: { readonly action: string; readonly command: string };
  readonly expectedDetail?: string;
}

function fixtureResponses(trunk: string, head: string, scenario: Scenario): Readonly<Record<string, unknown>> {
  const branchArgs = ['api', 'repos/org/repo/branches/main'];
  const rulesArgs = ['api', 'repos/org/repo/rules/branches/main?per_page=100', '--paginate', '--slurp'];
  const graphqlArgs = ['api', 'graphql'];
  const branch = requiredCiFixture(branchArgs, { repo: 'org/repo', branch: 'main', trunk, head });
  const rules = requiredCiFixture(rulesArgs, { repo: 'org/repo', branch: 'main', trunk, head });
  const query = 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }';
  const graphql = requiredCiFixture([
    ...graphqlArgs,
    '--paginate', '--slurp', '-f', `query=${query}`, '-f', 'owner=org', '-f', 'repo=repo', '-f', `oid=${head}`,
  ], {
    repo: 'org/repo', branch: 'main', trunk, head,
    ...(scenario.conclusion === undefined ? {} : { conclusion: scenario.conclusion }),
    ...(scenario.appId === undefined ? {} : { appId: scenario.appId }),
  });
  const branchValue = scenario.required === false
    ? { name: 'main', commit: { sha: trunk }, protection: { required_status_checks: { contexts: [], checks: [] } } }
    : scenario.branchReadable === false ? null : branch;
  const runsValue = scenario.runsReadable === false ? null : graphql;
  const alteredRuns = Array.isArray(runsValue) ? structuredClone(runsValue) as unknown[] : runsValue;
  if (Array.isArray(alteredRuns) && alteredRuns[0] !== undefined && scenario.runHead !== undefined) {
    const first = alteredRuns[0] as { data: { repository: { object: { oid: string } } } };
    first.data.repository.object.oid = scenario.runHead;
  }
  if (Array.isArray(alteredRuns) && alteredRuns[0] !== undefined && scenario.emptyRuns === true) {
    const first = alteredRuns[0] as { data: { repository: { object: { statusCheckRollup: { contexts: { nodes: unknown[]; totalCount: number } } } } } };
    first.data.repository.object.statusCheckRollup.contexts.nodes = [];
    first.data.repository.object.statusCheckRollup.contexts.totalCount = 0;
  }
  return {
    'repos/org/repo/branches/main': branchValue,
    'repos/org/repo/rules/branches/main?per_page=100': rules,
    graphql: alteredRuns,
  };
}

let sharedNextReqCiGhShim: string | undefined;

function getSharedNextReqCiGhShim(): string {
  if (sharedNextReqCiGhShim !== undefined) return sharedNextReqCiGhShim;
  const tmp = mkdtempSync(join(tmpdir(), 'svega-next-req-ci-gh-'));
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
  emit_file "$dir/repo.out"
  exit 0
fi
if [ "\${1-}" = pr ] && [ "\${2-}" = view ]; then
  if [ "\${3-}" != 42 ] && [ "\${3-}" != 'svega/task-1' ]; then
    printf 'no pull requests found' >&2; exit 1
  fi
  if [ -f "$dir/pr.unreadable" ]; then
    printf 'no pull requests found' >&2; exit 1
  fi
  if [ "\${3-}" = 42 ]; then emit_file "$dir/pr42.out"; else emit_file "$dir/prBranch.out"; fi
  exit 0
fi
if [ "\${1-}" = api ]; then
  shift
  req_key="\${1-}"
  if [ "$req_key" = graphql ]; then
    emit_file "$dir/resp_graphql.out"
    exit 0
  fi
  if [ "$req_key" = 'repos/org/repo/branches/main' ]; then
    if [ -f "$dir/branch.unreadable" ]; then printf 'branch unavailable' >&2; exit 1; fi
    emit_file "$dir/resp_branch.out"
    exit 0
  fi
  if [ "$req_key" = 'repos/org/repo/rules/branches/main?per_page=100' ]; then
    emit_file "$dir/resp_rules.out"
    exit 0
  fi
  printf 'null'
  exit 0
fi
printf 'write or unexpected gh operation blocked: %s' "$*" >&2
exit 97
`, { mode: 0o755 });
  sharedNextReqCiGhShim = shim;
  return shim;
}

function fakeGh(root: string, trunk: string, head: string) {
  const bin = join(root, 'gh-bin');
  const calls = join(bin, 'calls.jsonl');
  mkdirSync(bin, { recursive: true });
  const scriptPath = join(bin, 'gh');
  rmSync(scriptPath, { force: true });
  symlinkSync(getSharedNextReqCiGhShim(), scriptPath);
  writeFileSync(join(bin, 'pr42.out'), JSON.stringify({
    state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: head, baseRefOid: trunk,
  }));
  writeFileSync(join(bin, 'prBranch.out'), JSON.stringify({
    number: 42, state: 'OPEN', headRefOid: head, mergedAt: null, mergeCommit: null, statusCheckRollup: [],
  }));
  return {
    env: (base: NodeJS.ProcessEnv, scenario: Scenario) => {
      const responses = fixtureResponses(trunk, head, scenario);
      writeFileSync(join(bin, 'repo.out'), JSON.stringify(
        scenario.repoReadable === false
          ? { nameWithOwner: 'wrong/repo' }
          : { defaultBranchRef: { name: 'main', target: { oid: trunk } }, nameWithOwner: 'org/repo', url: 'https://github.com/org/repo' },
      ));
      rmSync(join(bin, 'pr.unreadable'), { force: true });
      if (scenario.prReadable === false) writeFileSync(join(bin, 'pr.unreadable'), '1');
      rmSync(join(bin, 'branch.unreadable'), { force: true });
      if (scenario.branchReadable === false) writeFileSync(join(bin, 'branch.unreadable'), '1');
      writeFileSync(join(bin, 'resp_branch.out'), JSON.stringify(responses['repos/org/repo/branches/main'] ?? null));
      writeFileSync(join(bin, 'resp_rules.out'), JSON.stringify(responses['repos/org/repo/rules/branches/main?per_page=100'] ?? null));
      writeFileSync(join(bin, 'resp_graphql.out'), JSON.stringify(responses.graphql ?? null));
      writeFileSync(calls, '');
      return { ...base, PATH: `${bin}${delimiter}${base.PATH ?? ''}` };
    },
    readCalls: () => readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]),
  };
}

function stateSnapshot(root: string): string {
  return readdirSync(root, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name)).map((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? `${entry.name}/${stateSnapshot(path)}` : `${entry.name}:${readFileSync(path).toString('base64')}`;
  }).join('\n');
}

test('work next observes current required CI before suggesting merge', async (t) => {
  const fx = makeFixture(t, { 'app.js': 'export const value = 1;\n' });
  const add = await fx.run(['work', 'add', 'Observe CI', '--change', '--owner', 'builder']);
  assert.equal(add.code, 0, add.stderr);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const initial = JSON.parse(readFileSync(storePath, 'utf8')) as { items: { binding: { worktreeRoot: string } }[] };
  const worktree = initial.items[0]?.binding.worktreeRoot;
  assert.ok(worktree);
  const reproduced = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--',
    ...(process.platform !== 'win32'
      ? ['/bin/sh', '-c', `PATH=/usr/bin:/bin; grep -Eq "export const value = [1-9]" app.js && printf "TAP version 13\\n# Subtest: app\\nok 1 - app\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"`]
      : [process.execPath, '--test-reporter=tap', '--input-type=module', '-e', APP_PROBE])]);
  assert.equal(reproduced.code, 0, `${reproduced.stdout}\n${reproduced.stderr}`);
  writeFileSync(join(worktree, 'app.js'), 'export const value = 2;\n');
  fx.git(worktree, 'add', '.');
  fx.git(worktree, 'commit', '-m', 'change value');
  const gate = await fx.run(['work', 'gate', 'task-1']);
  assert.equal(gate.code, 0, gate.stderr);
  const review = await fx.run(['work', 'verdict', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'verified']);
  assert.equal(review.code, 0, review.stderr);
  const trunk = fx.git(worktree, 'rev-parse', 'main');
  const head = fx.git(worktree, 'rev-parse', 'HEAD');
  assert.match(trunk, SHA);
  assert.match(head, SHA);
  const reviewed = JSON.parse(readFileSync(storePath, 'utf8')) as { items: Record<string, unknown>[] };
  const baseline = JSON.stringify({ ...reviewed, items: reviewed.items.map(item => ({ ...item, pr: 42 })) });
  const gh = fakeGh(fx.root, trunk, head);
  const scenarios: readonly Scenario[] = [
    { name: 'required success', expectedCommand: true, expectedCheckCalls: 3 },
    { name: 'explicitly empty rules', required: false, expectedCommand: true, expectedCheckCalls: 2 },
    { name: 'cancelled run', conclusion: 'CANCELLED', expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required checks are unconfirmed' },
    { name: 'no runs', emptyRuns: true, expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required checks are unconfirmed' },
    { name: 'wrong app', appId: 999, expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required CI data is unreadable' },
    { name: 'unreadable runs', runsReadable: false, expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required CI data is unreadable' },
    { name: 'unreadable list', branchReadable: false, expectedCommand: false, expectedCheckCalls: 2, expectedReason: 'required CI data is unreadable' },
    { name: 'wrong head', runHead: 'c'.repeat(40), expectedCommand: false, expectedCheckCalls: 3 },
    { name: 'unreadable repository', repoReadable: false, expectedCommand: false, expectedCheckCalls: 0, expectedReason: 'required CI data is unreadable' },
    { name: 'already queued', expectedCommand: false, expectedCheckCalls: 0,
      expectedNext: { action: 'wait for merge (queued)', command: 'svega task status' } },
    { name: 'missing PR', prReadable: false, expectedCommand: false, expectedCheckCalls: 0,
      expectedNext: { action: 'open a pull request for svega/task-1', command: 'gh pr create --head svega/task-1' } },
  ];

  for (const scenario of scenarios) {
    writeFileSync(storePath, baseline);
    if (scenario.name === 'already queued') {
      const store = JSON.parse(readFileSync(storePath, 'utf8')) as { items: Record<string, unknown>[] };
      writeFileSync(storePath, JSON.stringify({ ...store, items: store.items.map(item => ({ ...item, landingPending: { status: 'queued', at: '2026-12-15T00:00:00.000Z' } })) }));
    }
    if (scenario.name === 'missing PR') {
      const store = JSON.parse(readFileSync(storePath, 'utf8')) as { items: Record<string, unknown>[] };
      writeFileSync(storePath, JSON.stringify({ ...store, items: store.items.map(({ pr: _pr, ...item }) => item) }));
    }
    const env = gh.env(fx.env, scenario);
    const json = await fx.run(['work', 'next', '--json'], { env });
    assert.equal(json.code, 0, `${scenario.name}: ${json.stderr}`);
    const actions = JSON.parse(json.stdout) as { command?: string; action: string }[];
    const action = actions[0];
    assert.ok(action, `${scenario.name}: missing task action`);
    assert.equal(action.command === 'svega task merge task-1', scenario.expectedCommand,
      `${scenario.name}: ${json.stdout} calls=${JSON.stringify(gh.readCalls())}`);
    if (scenario.expectedReason !== undefined) assert.ok(action.action.includes(scenario.expectedReason), `${scenario.name}: ${action.action}`);
    if (scenario.expectedNext !== undefined) {
      assert.deepEqual({ action: action.action, command: action.command }, scenario.expectedNext, `${scenario.name}: next action`);
    }
    const readCalls = gh.readCalls();
    assert.equal(readCalls.filter(call => call[0] === 'api').length, scenario.expectedCheckCalls, `${scenario.name}: API reads`);
    assert.ok(readCalls.every(call => call[0] === 'api' || (call[0] === 'repo' && call[1] === 'view') || (call[0] === 'pr' && call[1] === 'view')),
      `${scenario.name}: unexpected or mutating gh operation`);
    assert.ok(readCalls.filter(call => call[0] === 'api').every(call => {
      const methodIndex = call.indexOf('--method');
      return (methodIndex < 0 || call[methodIndex + 1] === 'GET') && !call.includes('--input');
    }), `${scenario.name}: API write blocked`);
    const text = await fx.run(['work', 'next'], { env });
    assert.equal(text.code, 0, `${scenario.name}: ${text.stderr}`);
    assert.equal(text.stdout.includes('svega task merge task-1'), scenario.expectedCommand, `${scenario.name}: text output`);
    if (scenario.expectedNext !== undefined) {
      assert.ok(text.stdout.includes(scenario.expectedNext.action), `${scenario.name}: ${text.stdout}`);
      assert.ok(text.stdout.includes(scenario.expectedNext.command), `${scenario.name}: ${text.stdout}`);
    }
    assert.equal(fx.git(worktree, 'status', '--porcelain'), '', `${scenario.name}: worktree changed`);
  }
});

test('task check-merge withholds merge previews until required CI is confirmed', async (t) => {
  const fx = makeFixture(t, { 'app.js': 'export const value = 1;\n' });
  const add = await fx.run(['work', 'add', 'Preview CI', '--change', '--owner', 'builder']);
  assert.equal(add.code, 0, add.stderr);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const initial = JSON.parse(readFileSync(storePath, 'utf8')) as { items: { binding: { worktreeRoot: string } }[] };
  const worktree = initial.items[0]?.binding.worktreeRoot;
  assert.ok(worktree);
  const reproduced = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--',
    ...(process.platform !== 'win32'
      ? ['/bin/sh', '-c', `PATH=/usr/bin:/bin; grep -Eq "export const value = [1-9]" app.js && printf "TAP version 13\\n# Subtest: app\\nok 1 - app\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"`]
      : [process.execPath, '--test-reporter=tap', '--input-type=module', '-e', APP_PROBE])]);
  assert.equal(reproduced.code, 0, `${reproduced.stdout}\n${reproduced.stderr}`);
  writeFileSync(join(worktree, 'app.js'), 'export const value = 2;\n');
  fx.git(worktree, 'add', '.');
  fx.git(worktree, 'commit', '-m', 'change value');
  assert.equal((await fx.run(['work', 'gate', 'task-1'])).code, 0);
  assert.equal((await fx.run(['work', 'verdict', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'verified'])).code, 0);
  const trunk = fx.git(worktree, 'rev-parse', 'main');
  const head = fx.git(worktree, 'rev-parse', 'HEAD');
  const reviewed = JSON.parse(readFileSync(storePath, 'utf8')) as { items: Record<string, unknown>[] };
  writeFileSync(storePath, JSON.stringify({ ...reviewed, items: reviewed.items.map(item => ({ ...item, pr: 42 })) }));
  const gh = fakeGh(fx.root, trunk, head);
  const scenarios: readonly Scenario[] = [
    { name: 'required success', expectedCommand: true, expectedCheckCalls: 3 },
    { name: 'explicitly empty rules', required: false, expectedCommand: true, expectedCheckCalls: 2 },
    { name: 'cancelled run', conclusion: 'CANCELLED', expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required checks are unconfirmed', expectedDetail: 'unit' },
    { name: 'failing run', conclusion: 'FAILURE', expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required checks failed', expectedDetail: 'unit' },
    { name: 'no runs', emptyRuns: true, expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required checks are unconfirmed', expectedDetail: 'unit' },
    { name: 'unreadable runs', runsReadable: false, expectedCommand: false, expectedCheckCalls: 3, expectedReason: 'required CI data is unreadable', expectedDetail: 'Check result pages are malformed or incomplete.' },
  ];

  for (const scenario of scenarios) {
    const env = gh.env(fx.env, scenario);
    const before = readFileSync(storePath, 'utf8');
    const beforeState = stateSnapshot(fx.stateDir());
    const json = await fx.run(['work', 'check-merge', 'task-1', '--mode', 'full', '--json'], { env });
    assert.equal(json.code, scenario.expectedCommand ? 0 : 1, `${scenario.name}: ${json.stderr}`);
    const preview = JSON.parse(json.stdout) as { next: string; impact: { action: string }; hold?: { kind: string; reason?: string; checks?: string[] } };
    assert.equal(preview.impact.action, scenario.expectedCommand ? 'merge' : 'hold-required-ci', scenario.name);
    assert.equal(preview.next.includes('svega task merge task-1'), scenario.expectedCommand, `${scenario.name}: ${preview.next}`);
    if (!scenario.expectedCommand) {
      assert.ok(preview.hold, `${scenario.name}: ${json.stdout}`);
      assert.equal(preview.hold.kind, scenario.conclusion === 'FAILURE' ? 'ci-failed' : scenario.runsReadable === false ? 'ci-unreadable' : 'ci-unconfirmed');
      assert.ok(preview.next.includes(scenario.expectedReason ?? ''), `${scenario.name}: ${preview.next}`);
      assert.ok(preview.next.includes(scenario.expectedDetail ?? ''), `${scenario.name}: ${preview.next}`);
      if (scenario.conclusion === 'FAILURE') assert.deepEqual(preview.hold.checks, ['unit']);
      if (scenario.runsReadable === false) assert.equal(preview.hold.reason, scenario.expectedDetail);
    }
    const readCalls = gh.readCalls();
    assert.equal(readCalls.filter(call => call[0] === 'api').length, scenario.expectedCheckCalls, `${scenario.name}: API reads ${json.stdout} calls=${JSON.stringify(readCalls)}`);
    assert.ok(readCalls.every(call => call[0] === 'api' || (call[0] === 'repo' && call[1] === 'view') || (call[0] === 'pr' && call[1] === 'view')),
      `${scenario.name}: unexpected or mutating gh operation`);
    assert.equal(readFileSync(storePath, 'utf8'), before, `${scenario.name}: task state changed`);
    assert.equal(stateSnapshot(fx.stateDir()), beforeState, `${scenario.name}: repository state changed`);
    const text = await fx.run(['work', 'check-merge', 'task-1', '--mode', 'full'], { env });
    assert.equal(text.code, scenario.expectedCommand ? 0 : 1, `${scenario.name}: ${text.stderr}`);
    assert.equal(text.stdout.includes('svega task merge task-1'), scenario.expectedCommand, `${scenario.name}: ${text.stdout}`);
    if (!scenario.expectedCommand) {
      assert.ok(text.stdout.includes(scenario.expectedReason ?? ''), `${scenario.name}: ${text.stdout}`);
      assert.ok(text.stdout.includes(scenario.expectedDetail ?? ''), `${scenario.name}: ${text.stdout}`);
    }
    const allCalls = gh.readCalls();
    assert.ok(allCalls.every(call => call[0] === 'api' || (call[0] === 'repo' && call[1] === 'view') || (call[0] === 'pr' && call[1] === 'view')),
      `${scenario.name}: unexpected or mutating gh operation after text preview`);
    assert.ok(allCalls.filter(call => call[0] === 'api').every(call => {
      const methodIndex = call.indexOf('--method');
      return (methodIndex < 0 || call[methodIndex + 1] === 'GET') && !call.includes('--input');
    }), `${scenario.name}: API write after text preview`);
    assert.equal(readFileSync(storePath, 'utf8'), before, `${scenario.name}: task state changed after text preview`);
    assert.equal(stateSnapshot(fx.stateDir()), beforeState, `${scenario.name}: repository state changed after text preview`);
    assert.equal(fx.git(worktree, 'status', '--porcelain'), '', `${scenario.name}: worktree changed`);
  }
});
