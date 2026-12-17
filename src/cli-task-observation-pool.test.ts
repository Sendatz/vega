import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

type GhBehavior = 'batch' | 'fail' | 'change' | 'unreachable' | 'mismatched' | 'partial'
  | 'logged-out' | 'no-remote' | 'non-github' | 'repo-partial' | 'repo-malformed' | 'malformed' | 'hanging';

function makeGh(root: string, storePath: string, behavior: GhBehavior): string {
  const bin = join(root, `fake-gh-${behavior}`);
  mkdirSync(bin, { recursive: true });
  const path = join(bin, 'gh');
  const source = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const storePath = ${JSON.stringify(storePath)};
const behavior = ${JSON.stringify(behavior)};
const changedFlag = ${JSON.stringify(join(root, `fake-gh-${behavior}`, 'changed.flag'))};
if (behavior === 'change' && !fs.existsSync(changedFlag) && ((args[0] === 'repo' && args[1] === 'view') || (args[0] === 'pr' && args[1] === 'view'))) {
    const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    store.items[0].title = 'Changed during observation';
    fs.writeFileSync(storePath, JSON.stringify(store, null, 2) + '\\n');
    fs.writeFileSync(changedFlag, 'changed');
}
const unreachable = () => { process.stderr.write('error connecting to api.github.com\\ncheck your internet connection or https://githubstatus.com\\n'); process.exit(1); };
if (behavior === 'unreachable') unreachable();
const discoveryFailures = {
  'logged-out': [4, 'To get started with GitHub CLI, please run:  gh auth login'],
  'no-remote': [1, 'no git remotes found'],
  'non-github': [1, 'none of the git remotes configured for this repository point to a known GitHub host'],
  'repo-partial': [1, 'HTTP 502'],
};
if (args[0] === 'repo' && args[1] === 'view') {
  if (Object.hasOwn(discoveryFailures, behavior)) {
    if (behavior === 'repo-partial') process.stdout.write('{"nameWithOwner":');
    process.stderr.write(discoveryFailures[behavior][1] + '\\n');
    process.exitCode = discoveryFailures[behavior][0];
    return;
  }
  if (behavior === 'repo-malformed') { process.stdout.write('not json'); process.exitCode = 0; return; }
  process.stdout.write(JSON.stringify({nameWithOwner:'org/repo',url:'https://github.com/org/repo'}));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'graphql') {
  if (behavior === 'fail') { process.stderr.write('offline'); process.exit(1); }
  const branches = args.filter((arg) => /^b[0-9]+=/.test(arg)).map((arg) => arg.slice(arg.indexOf('=') + 1));
  if (behavior === 'partial') unreachable();
  if (behavior === 'malformed') { process.stdout.write('not json'); process.exitCode = 0; return; }
  if (behavior === 'hanging') { setInterval(() => {}, 1000); return; }
  const repository = {nameWithOwner:'org/repo'};
  const head = 'a'.repeat(40);
  const other = (branch) => ({number:5,state:'MERGED',headRefOid:head,headRefName:branch,mergedAt:'2026-01-01T00:00:00Z',mergeCommit:{oid:head},isCrossRepository:false,baseRepository:{nameWithOwner:'org/repo'},commits:{nodes:[{commit:{oid:head,statusCheckRollup:null}}]}});
  branches.forEach((branch, index) => { repository['q' + index] = {nodes: behavior === 'mismatched' && branch === 'svega/task-1' ? [other(branch)] : [],pageInfo:{hasNextPage:false}}; });
  process.stdout.write(JSON.stringify({data:{repository}}));
  process.exit(0);
}
process.stderr.write('unexpected gh args: ' + args.join(' '));
process.exit(1);
`;
  writeFileSync(path, source, { mode: 0o755 });
  chmodSync(path, 0o755);
  return bin;
}

function environment(fx: ReturnType<typeof makeFixture>, behavior: GhBehavior): NodeJS.ProcessEnv {
  const bin = makeGh(fx.root, defaultWorkStorePath(fx.stateDir()), behavior);
  return { ...fx.env, PATH: `${bin}:${fx.env.PATH ?? ''}` };
}

test('task status and next use a successful grouped remote observation for multiple open tasks', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);
  const env = environment(fx, 'batch');

  const status = await fx.run(['task', 'status', '--json'], { env });
  assert.equal(status.code, 0, status.stderr);
  const statusValue = JSON.parse(status.stdout) as { readonly observed: Readonly<Record<string, { readonly remote: { readonly available: boolean } }>>; readonly remote: { readonly available: boolean } };
  assert.equal(Object.keys(statusValue.observed).length, 2);
  assert.ok(Object.values(statusValue.observed).every(({ remote }) => remote.available));
  assert.equal(statusValue.remote.available, true);

  const next = await fx.run(['task', 'next', '--json'], { env });
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly actor: string; readonly action: string; readonly command?: string }[];
  assert.equal(actions.length, 2);
  assert.ok(actions.every(({ actor, action }) => actor !== 'none' && action.length > 0));
});

test('task next does not suggest merging when grouped remote observation fails', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);

  const next = await fx.run(['task', 'next', '--json'], { env: environment(fx, 'fail') });
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly actor: string; readonly action: string; readonly command?: string }[];
  assert.equal(actions.length, 2);
  assert.ok(actions.every(({ action, command }) => !/merge/i.test(action) && !/task merge/.test(command ?? '')));
});

test('task next holds an item changed while grouped observation is in flight', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);

  const next = await fx.run(['task', 'next', '--json'], { env: environment(fx, 'change') });
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly title: string; readonly actor: string; readonly action: string; readonly command?: string }[];
  const changed = actions.find(({ title }) => title === 'Changed during observation');
  assert.equal(changed?.actor, 'none');
  assert.match(changed?.action ?? '', /changed during observation.*retry/i);
  assert.equal(changed?.command, undefined);
});

test('task status marks the remote summary unavailable when a task changes during observation', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);

  const status = await fx.run(['task', 'status', '--json'], { env: environment(fx, 'change') });
  assert.equal(status.code, 0, status.stderr);
  const value = JSON.parse(status.stdout) as { readonly observed: Readonly<Record<string, unknown>>; readonly remote: { readonly available: boolean } };
  assert.equal(value.remote.available, false);
  assert.equal(Object.hasOwn(value.observed, 'task-1'), false);
});

test('target action retries when its task changes during observation', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  const env = environment(fx, 'change');

  const check = await fx.run(['task', 'check-merge', 'task-1'], { env });
  assert.notEqual(check.code, 0);
  assert.match(check.stderr, /changed during observation.*retry|retry.*changed during observation/i);
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as { readonly items: readonly { readonly title: string }[] };
  assert.equal(store.items[0]?.title, 'Changed during observation');
});

const DISCOVERY_FAILURES: readonly string[] = ['absent', 'unreachable', 'logged-out', 'no-remote', 'non-github'];

for (const gh of [
  'absent', 'unreachable', 'logged-out', 'no-remote', 'non-github',
  'mismatched', 'partial', 'repo-partial', 'repo-malformed', 'malformed', 'hanging',
] as const) {
  const merged = DISCOVERY_FAILURES.includes(gh);
  test(`task status and next ${merged ? 'record' : 'do not record'} a local merge with multiple open tasks and ${gh} gh`, async (t) => {
    const fx = makeFixture(t, { 'search.js': 'export const empty = null;\n' });
    assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
    assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);
    const reproduced = await fx.run([
      'task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '-e',
      "require('node:test')('loads', async () => { await import('./search.js'); });",
    ]);
    assert.equal(reproduced.code, 0, reproduced.stderr);
    const storePath = defaultWorkStorePath(fx.stateDir());
    const added = JSON.parse(readFileSync(storePath, 'utf8')) as { readonly items: readonly { readonly binding: { readonly worktreeRoot: string } }[] };
    const worktree = added.items[0]?.binding.worktreeRoot ?? '';
    writeFileSync(join(worktree, 'search.js'), 'export const empty = [];\n');
    fx.git(worktree, 'commit', '-am', 'change');
    assert.equal((await fx.run(['task', 'run-checks', 'task-1'])).code, 0);
    assert.equal((await fx.run(['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'ok'])).code, 0);
    fx.git(fx.repo, 'merge', '--ff-only', 'svega/task-1');
    const env = gh === 'absent' ? fx.env : environment(fx, gh);

    const next = await fx.run(['task', 'next', '--json'], { env });
    assert.equal(next.code, 0, next.stderr);
    const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly actor: string; readonly action: string; readonly command?: string }[];
    assert.ok(actions.some(({ id }) => id === 'task-2'));
    assert.equal(actions.some(({ id }) => id === 'task-1'), !merged);
    assert.ok(actions.every(({ command }) => !/pr create|task merge/.test(command ?? '')));
    if (!merged) {
      const held = actions.find(({ id }) => id === 'task-1');
      assert.equal(held?.actor, 'none');
      assert.equal(held?.command, undefined);
      assert.match(held?.action ?? '', /unavailable.*retry/i);
    }

    const status = await fx.run(['task', 'status', '--json'], { env });
    assert.equal(status.code, 0, status.stderr);
    const value = JSON.parse(status.stdout) as { readonly remote: { readonly available: boolean } };
    assert.equal(value.remote.available, false);
    const stored = JSON.parse(readFileSync(storePath, 'utf8')) as { readonly items: readonly { readonly stage: string }[] };
    assert.equal(stored.items[0]?.stage, merged ? 'merged' : 'review-passed');
    assert.notEqual(stored.items[1]?.stage, 'merged');
  });
}
