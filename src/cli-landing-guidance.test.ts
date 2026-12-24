import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import {
  isCommandSafeRef, landingCheckCommand, landingMergeCommand, landingRecovery, stackedPreviewAdvice, unresolvedCheckCommand,
} from './cli-landing-guidance.js';
import { installFakeGh } from './cli-landing-install.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

const SHA = 'a'.repeat(40);
const LOW = { tier: 'low', decision: 'auto-merge', reasons: [] } as const;
const UNSAFE = ['a;id', 'a$(id)', 'a`id`', 'a|id', 'a&id', "a'b", 'a"b', 'a>b', 'a b', 'a\nid', 'main\n', 'a{b}', '%PATH%', '-x', '--merge', ''];
const WRITE = /svega (?:task|work|pr|land) (?:merge|land)\b/u;

function request(flags: readonly string[] = [], trunk?: string) {
  return { flag: (name: string) => flags.includes(name), value: (name: string) => name === 'trunk' ? trunk : undefined };
}

test('task and PR guidance repeats exactly the requested landing mode and trunk', () => {
  const cases: readonly (readonly [readonly string[], string | undefined, string])[] = [
    [[], undefined, ''],
    [['risk-auto'], undefined, ' --risk-auto'],
    [['auto-merge'], undefined, ' --auto-merge'],
    [['merge-queue'], undefined, ' --merge-queue'],
    [['merge-commit'], undefined, ' --merge-commit'],
    [[], 'release', ' --trunk release'],
    [['risk-auto', 'merge-queue'], 'origin/release-1.2', ' --risk-auto --merge-queue --trunk origin/release-1.2'],
    [['merge-commit'], SHA, ` --merge-commit --trunk ${SHA}`],
    [['stacked', 'dry-run', 'merge', 'json'], undefined, ''],
  ];
  for (const [flags, trunk, suffix] of cases) {
    const args = request(flags, trunk);
    assert.equal(landingMergeCommand(args, 'task-1', SHA), `svega task merge task-1${suffix}`);
    for (const target of ['task check-merge task-1', 'pr check-merge --pr 42']) {
      assert.equal(landingCheckCommand(args, target, SHA), `svega ${target}${suffix}`);
      assert.equal(unresolvedCheckCommand(args, target), `svega ${target}${suffix}`);
    }
  }
});

test('an unsafe trunk becomes a fresh check of the pinned commit or no command at all', () => {
  for (const trunk of UNSAFE) {
    const args = request(['risk-auto'], trunk);
    const check = `svega task check-merge task-1 --risk-auto --trunk ${SHA}`;
    assert.equal(isCommandSafeRef(trunk), false, JSON.stringify(trunk));
    assert.equal(landingMergeCommand(args, 'task-1', SHA), check);
    assert.equal(landingCheckCommand(args, 'task check-merge task-1', SHA), check);
    assert.equal(unresolvedCheckCommand(args, 'task check-merge task-1'), undefined);
    assert.equal(stackedPreviewAdvice(args, 'task check-merge task-1'), 'Preview a dependent PR with a check that uses --stacked.');
  }
});

test('recovery keeps the mode and trunk and never suggests a merge', () => {
  const args = request(['merge-queue'], 'release');
  const input = { prNumber: 42, target: 'pr check-merge --pr 42', trunkSha: SHA, mode: 'full', risk: LOW } as const;
  const recovery = landingRecovery(args, input);
  assert.match(recovery, /SVEGA_MERGE_GROUP_SHA/u);
  assert.match(recovery, /svega pr verify-features --pr 42 --by <reviewer> --trunk release, /u);
  assert.match(recovery, /check again with: svega pr check-merge --pr 42 --merge-queue --trunk release$/u);
  assert.doesNotMatch(landingRecovery(request(['risk-auto']), input), /SVEGA_MERGE_GROUP_SHA|--trunk/u);

  const stacked = landingRecovery(args, { ...input, mode: 'stack' });
  assert.match(stacked, /full mode with: svega pr check-merge --pr 42 --merge-queue --trunk release$/u);
  const human = landingRecovery(args, { ...input, risk: { ...LOW, tier: 'medium', decision: 'human-review' } });
  assert.equal(human, 'Request human review of this change before merging.');
  const pinned = landingRecovery(request(['auto-merge'], 'a$(id)'), input);
  assert.doesNotMatch(pinned, /\$\(/u);
  for (const text of [recovery, stacked, human, pinned]) assert.doesNotMatch(text, WRITE);
});

test('task aliases print the requested mode and trunk for eligible, waiting and refused landings', async (t) => {
  const fx = makeFixture(t, { 'search.js': 'export const empty = null;\n' });
  const bin = join(fx.root, 'fake-gh');
  const env = { ...fx.env, PATH: `${bin}${delimiter}${fx.env.PATH ?? ''}` };
  const run = (args: readonly string[], change: NodeJS.ProcessEnv = {}) => fx.run([...args], { env: { ...env, ...change } });
  const next = async (code: number, args: readonly string[], change?: NodeJS.ProcessEnv) => {
    const result = await run([...args, '--json'], change);
    assert.equal(result.code, code, `${args.join(' ')}\n${result.stdout}${result.stderr}`);
    return (JSON.parse(result.stdout) as { readonly next: string }).next;
  };
  assert.equal((await run(['task', 'add', 'Fix search', '--bug', '--expected-result', 'returns empty state', '--owner', 'implementer'])).code, 0);
  assert.match(await next(1, ['task', 'check-merge', 'task-1', '--risk-auto', '--trunk', 'main']),
    /before retrying with: svega task check-merge task-1 --risk-auto --trunk main$/u);
  assert.equal((await run(['task', 'reproduce', 'task-1', '--', process.execPath, '-e',
    "process.exit(require('node:fs').readFileSync('search.js', 'utf8').includes('[]') ? 0 : 1);"])).code, 0);
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as { items: { binding: { worktreeRoot: string } }[] };
  const worktree = store.items[0]?.binding.worktreeRoot;
  assert.ok(worktree);
  writeFileSync(join(worktree, 'search.js'), 'export const empty = [];\n');
  fx.git(worktree, 'add', '.');
  fx.git(worktree, 'commit', '-m', 'fix search');
  assert.equal((await run(['task', 'run-checks', 'task-1'])).code, 0);
  assert.equal((await run(['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'checked'])).code, 0);
  const trunk = fx.git(fx.repo, 'rev-parse', 'main');
  installFakeGh(bin, join(fx.root, 'gh.log'), fx.git(worktree, 'rev-parse', 'HEAD'), trunk);
  writeFileSync(join(fx.repo, '.git', 'refs', 'heads', 'a$(id)'), `${trunk}\n`);

  assert.equal(await next(0, ['work', 'land', 'task-1']), 'svega task merge task-1');
  assert.equal(await next(0, ['work', 'check-merge', 'task-1', '--trunk', 'main']), 'svega task merge task-1 --trunk main');
  assert.equal(await next(0, ['task', 'land', 'task-1', '--trunk', 'refs/heads/a$(id)']), `svega task check-merge task-1 --trunk ${trunk}`);
  assert.match(await next(1, ['task', 'check-merge', 'task-1', '--merge-commit', '--trunk', 'main'], { ADMISSION_CI: 'FAILURE' }),
    /; then run svega task check-merge task-1 --merge-commit --trunk main$/u);
  assert.equal(await next(1, ['work', 'land', 'task-1', '--risk-auto', '--trunk', 'main']),
    'Request human review of this change before merging.');
});

test('a refused stacked merge previews the same trunk', () => {
  assert.equal(stackedPreviewAdvice(request(), 'pr check-merge --pr 42'),
    'Preview a dependent PR with: svega pr check-merge --pr 42 --stacked');
  assert.equal(stackedPreviewAdvice(request([], 'release'), 'task check-merge task-1'),
    'Preview a dependent PR with: svega task check-merge task-1 --stacked --trunk release');
});
