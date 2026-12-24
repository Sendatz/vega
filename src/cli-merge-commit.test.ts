import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { runCliLanding } from './cli-landing-admission.js';
import { installFakeGh } from './cli-landing-install.test.fixture.js';
import { inProcessCliWorkExecutor } from './cli-test-runner.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';
import { markImmediateWorkExecutor } from './runners/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('task merge --merge-commit lands the reviewed head and refuses unattended or stacked use before any write', async (t) => {
  const fx = makeFixture(t, { 'search.js': 'export const empty = null;\n' });
  const bin = join(fx.root, 'fake-gh');
  const env = { ...fx.env, PATH: `${bin}${delimiter}${fx.env.PATH ?? ''}` };
  const gh: string[] = [];
  const workExecutor = markImmediateWorkExecutor((command, args, options) => {
    if (command !== 'gh') return inProcessCliWorkExecutor(command, args, options);
    gh.push(args.join(' '));
    const squashed = args[1] === 'merge' ? args.map((arg) => arg === '--merge' ? '--squash' : arg) : args;
    return inProcessCliWorkExecutor(command, squashed, options);
  });
  const run = (...args: string[]) => fx.run(args, { env, workExecutor });
  const succeed = async (...args: string[]) => {
    const result = await run(...args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  await succeed('task', 'add', 'Fix search', '--bug', '--expected-result', 'returns empty state', '--owner', 'implementer');
  await succeed('task', 'reproduce', 'task-1', '--', process.execPath, '-e',
    "process.exit(require('node:fs').readFileSync('search.js', 'utf8').includes('[]') ? 0 : 1);");
  const storePath = defaultWorkStorePath(fx.stateDir());
  const item = () => JSON.parse(readFileSync(storePath, 'utf8')).items[0];
  const worktree = item().binding.worktreeRoot as string;
  writeFileSync(join(worktree, 'search.js'), 'export const empty = [];\n');
  fx.git(worktree, 'add', '.');
  fx.git(worktree, 'commit', '-m', 'fix search');
  const head = fx.git(worktree, 'rev-parse', 'HEAD');
  await succeed('task', 'run-checks', 'task-1');
  await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'node check passed');
  installFakeGh(bin, join(fx.root, 'gh.log'), head, fx.git(fx.repo, 'rev-parse', 'main'));
  writeFileSync(join(bin, 'gh-queue-absence'), '');

  gh.length = 0;
  const reviewed = readFileSync(storePath, 'utf8');
  const unattended = [['--auto-merge'], ['--merge-queue'], ['--risk-auto'], ['--stacked'], ['--mode', 'stack']];
  for (const command of [
    ...unattended.flatMap((flags) => ['merge', 'check-merge'].map((action) => ['task', action, 'task-1', ...flags])),
    ['task', 'land', 'task-1', '--merge'],
    ['task', 'split', 'task-1', '--children', 'children.json'],
    ['pr', 'merge', '--pr', '42'],
  ]) {
    const refused = await run(...command, '--merge-commit');
    assert.equal(refused.code, 1, command.join(' '));
    assert.match(refused.stderr, /--merge-commit/, command.join(' '));
    assert.deepEqual(gh, [], command.join(' '));
    assert.equal(readFileSync(storePath, 'utf8'), reviewed, command.join(' '));
  }

  assert.match(await succeed('task', 'check-merge', 'task-1', '--merge-commit'), /^next: svega task merge task-1 --merge-commit$/m);
  const preview = await run('task', 'merge', 'task-1', '--merge-commit', '--dry-run');
  assert.match(preview.stdout, /Landing dry-run\. Would create a merge commit for PR #42/);
  assert.deepEqual(gh.filter((call) => call.startsWith('pr merge')), []);

  await succeed('task', 'merge', 'task-1', '--merge-commit');
  assert.deepEqual(gh.filter((call) => call.startsWith('pr merge')), [`pr merge 42 --merge --match-head-commit ${head}`]);
  assert.equal(item().stage, 'merged');
});

test('CLI admission refuses a merge commit for unattended or stacked landings', async () => {
  const impact = {
    action: 'merge', reasons: [], overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [], carriedByPatchId: false,
    evaluatedRefs: { head: 'a'.repeat(40), trunk: 'b'.repeat(40) },
  } as const;
  const unexpected = async () => { throw new Error('unexpected host use'); };
  for (const action of ['check', 'merge'] as const) {
    for (const flags of [{ mergeQueue: true }, { riskAutoOnly: true }, { mode: 'stack' }] as const) {
      const outcome = await runCliLanding({
        repoRoot: '/fixture', prNumber: 42, mode: 'full', impact, action, mergeQueue: false, riskAutoOnly: false,
        mergeCommit: true, env: {}, executor: unexpected, readCandidate: unexpected, ...flags,
      });
      assert.equal(outcome.impact.action, 'blocked-no-verdict');
      assert.match(outcome.impact.reasons.join(' '), /--merge-commit/);
      assert.equal(outcome.result?.status, action === 'merge' ? 'blocked' : undefined);
    }
  }
});
