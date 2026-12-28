import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import { lastNonEmptyLine, makeFakeGhDir } from './work-cli-ext.test.fixture.js';
import { envWithoutGh, makeFixture } from './work-cli-merge.test.fixture.js';

test('canonical task lifecycle: add, reproduce, run-checks, record-review, check-merge --stacked, merge --stacked refusal, merge, and offline merge', async (t) => {
  const fx = makeFixture(t, { 'search.js': 'export const empty = null;\n' });
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const add = await fx.run([
    'task', 'add', 'Fix empty search results', '--bug', '--expected-result', 'returns empty state', '--owner', 'implementer',
  ], { env: offlineEnv });
  assert.equal(add.code, 0, add.stderr);
  assert.match(add.stdout, /Created task-1  Fix empty search results \(bug\)/);
  assert.match(add.stdout, /Branch  svega\/task-1/);

  const repro = await fx.run([
    'task', 'reproduce', 'task-1', '--', process.execPath, '-e',
    "const fs = require('node:fs'); process.exit(fs.readFileSync('search.js', 'utf8').includes('[]') ? 0 : 1);",
  ], { env: offlineEnv });
  assert.equal(repro.code, 0, repro.stderr);
  assert.match(repro.stdout, /task-1  Fix empty search results · Bug reproduced/);

  const store1 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt = store1.items[0].binding.worktreeRoot as string;
  writeFileSync(join(wt, 'search.js'), 'export const empty = [];\n');
  fx.git(wt, 'add', '.');
  fx.git(wt, 'commit', '-m', 'fix empty search');
  const headSha = fx.git(wt, 'rev-parse', 'HEAD');
  const trunkSha = fx.git(fx.repo, 'rev-parse', 'main');

  const checks = await fx.run(['task', 'run-checks', 'task-1'], { env: offlineEnv });
  assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
  assert.match(checks.stdout, /task-1  Fix empty search results · Checks passed/);

  const review = await fx.run([
    'task', 'record-review', 'task-1', '--pass-with-notes', '--by', 'reviewer',
    '--evidence', 'node check passed', '--summary', 'Verified empty array',
  ], { env: offlineEnv });
  assert.equal(review.code, 0, review.stderr);
  assert.match(review.stdout, /task-1  Fix empty search results · Independent review passed/);

  const mergedGhBin = makeFakeGhDir(fx.root, 'merged', 'svega/task-1', headSha, trunkSha);
  const ghEnv = { ...fx.env, PATH: `${mergedGhBin}${delimiter}${fx.env.PATH ?? ''}` };

  const stackedPreview = await fx.run(['task', 'check-merge', 'task-1', '--stacked'], { env: ghEnv });
  assert.equal(stackedPreview.code, 0, `${stackedPreview.stdout}\n${stackedPreview.stderr}`);
  assert.match(stackedPreview.stdout, /Review valid for dependent PR/);
  assert.equal(existsSync(join(mergedGhBin, 'merged.flag')), false);

  const stackedMergeRefused = await fx.run(['task', 'merge', 'task-1', '--stacked'], { env: ghEnv });
  assert.equal(stackedMergeRefused.code, 1);
  assert.match(stackedMergeRefused.stderr, /svega task check-merge task-1 --stacked/);
  assert.equal(existsSync(join(mergedGhBin, 'merged.flag')), false);

  const fullPreview = await fx.run(['task', 'check-merge', 'task-1'], { env: ghEnv });
  assert.equal(fullPreview.code, 0, fullPreview.stdout);
  assert.match(lastNonEmptyLine(fullPreview.stdout), /^next: svega task merge task-1/);
  assert.equal(existsSync(join(mergedGhBin, 'merged.flag')), false);

  const merged = await fx.run(['task', 'merge', 'task-1'], { env: ghEnv });
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  assert.equal(existsSync(join(mergedGhBin, 'merged.flag')), true);

  const add2 = await fx.run(['task', 'add', 'Offline change', '--change', '--owner', 'implementer'], { env: offlineEnv });
  assert.equal(add2.code, 0, add2.stderr);
  const probe2 = await fx.run([
    'task', 'reproduce', 'task-2', '--accept-passing-base', '--', process.execPath, '-e',
    `require('node:test')('empty is null or an empty array', async () => {
      const { empty } = await import('./search.js');
      require('node:assert/strict').ok(empty === null || (Array.isArray(empty) && empty.length === 0));
    });`,
  ], { env: offlineEnv });
  assert.equal(probe2.code, 0, `${probe2.stdout}\n${probe2.stderr}`);
  const store2 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt2 = store2.items.find((i: { id: string }) => i.id === 'task-2').binding.worktreeRoot as string;
  writeFileSync(join(wt2, 'search.js'), 'export const empty = [];\nexport const ok = true;\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'offline change');
  assert.equal((await fx.run(['task', 'run-checks', 'task-2'], { env: offlineEnv })).code, 0);
  assert.equal((await fx.run(['task', 'record-review', 'task-2', '--pass', '--by', 'reviewer', '--evidence', 'ok'], { env: offlineEnv })).code, 0);

  fx.git(fx.repo, 'merge', '--ff-only', 'svega/task-2');
  const offlineMergeStatus = await fx.run(['task', 'status'], { env: offlineEnv });
  assert.equal(offlineMergeStatus.code, 0, offlineMergeStatus.stderr);
  assert.match(offlineMergeStatus.stdout, /task-2 Independent review passed → Commit included in target/);
  assert.equal(offlineMergeStatus.stdout.includes('PR #0'), false);
});
