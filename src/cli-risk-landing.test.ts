import assert from 'node:assert/strict';
import test from 'node:test';
import { landingFeature } from './cli-landing.test.fixture.js';
import { assessPatchRisk } from './cli-patch-risk.js';
import { changedSource, fixtureDir, git, reviewedTask, source, testSource, writeFiles } from './cli-risk-landing.test.fixture.js';

test('small change with a test is low risk and merges with --risk-auto', async (t) => {
  const overlay = JSON.stringify({ verify: landingFeature(['search.js', 'search.test.js'], 'search.test.js') });
  const task = await reviewedTask(t, { '.svega.json': overlay, 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource, 'search.test.js': testSource });
  });

  await task.verify();
  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  const report = JSON.parse(preview.stdout);
  assert.equal(report.risk.tier, 'low');
  assert.equal(report.risk.decision, 'auto-merge');
  assert.equal(report.next, 'svega task merge task-1');

  const merged = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  assert.equal(JSON.parse(merged.stdout).risk.decision, 'auto-merge');
  assert.ok(task.ghCalls().includes('pr merge'));
});

test('patch risk keeps both protected rename paths and counts only added and deleted text lines', async (t) => {
  const worktreeRoot = await fixtureDir(t, 'svega-patch-risk-');
  const run = (...args: string[]) => git(worktreeRoot, ...args);
  run('init', '-q');
  run('config', 'diff.renames', 'false');
  writeFiles(worktreeRoot, { 'secrets/first key.txt': 'unchanged\n'.repeat(151), 'search.test.js': 'old();\n'.repeat(150) });
  run('add', '.');
  const baseSha = run('write-tree');
  run('mv', 'secrets/first key.txt', 'secrets/second key.txt');
  writeFiles(worktreeRoot, { 'search.test.js': 'newTest();\n'.repeat(150), 'image.bin': '\0binary' });
  run('add', '.');
  const patch = { worktreeRoot, baseSha, headSha: run('write-tree'), gateLoosening: [] };
  assert.equal((await assessPatchRisk({ ...patch, protectedPaths: [] })).decision, 'auto-merge');
  assert.deepEqual(await assessPatchRisk({ ...patch, protectedPaths: [{
    id: 'secrets', pattern: 'secrets/**', reason: 'Secrets need review.', suggestedCommand: 'ask', enforce: 'default',
    origin: { packId: 'fixture', scope: 'project' },
  }] }), {
    tier: 'high', decision: 'human-review', reasons: ['protected paths changed: secrets/second key.txt, secrets/first key.txt'],
  });

  writeFiles(worktreeRoot, { 'search.test.js': 'newTest();\n'.repeat(151) });
  run('add', '.');
  const risk = await assessPatchRisk({ ...patch, headSha: run('write-tree'), protectedPaths: Promise.resolve([]) });
  assert.deepEqual(risk.reasons, ['301 changed lines exceed the auto-merge limit of 300']);
});

test('renames keep the previous path for protected-path and lockfile risk, and binary files count no lines', async (t) => {
  const overlay = JSON.stringify({
    guard: { protectedPaths: [{ id: 'secrets', pattern: 'secrets/**', reason: 'Secrets need review.', enforce: 'default', suggestedCommand: 'ask a maintainer' }] },
  });
  const baseFiles = { '.svega.json': overlay, 'secrets/a b.txt': 'one\ntwo\nthree\n', 'package-lock.json': '{\n  "a": 1\n}\n' };
  const task = await reviewedTask(t, baseFiles, (worktree) => {
    git(worktree, 'mv', 'secrets/a b.txt', 'moved.txt');
    git(worktree, 'mv', 'package-lock.json', 'old-lock.txt');
    writeFiles(worktree, { 'image.bin': '\0\u0001\u0002', 'search.test.js': testSource });
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--json');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  const { risk } = JSON.parse(preview.stdout);
  assert.equal(risk.tier, 'high');
  assert.deepEqual(risk.reasons, ['protected paths changed: secrets/a b.txt', 'lockfile changed']);
});

test('a large pure rename counts no changed lines when diff.renames is disabled', async (t) => {
  const large = Array.from({ length: 151 }, (_, index) => `export const value${index} = ${index};\n`).join('');
  const overlay = JSON.stringify({ verify: landingFeature(['large.js', 'moved.js', 'search.test.js'], 'search.test.js') });
  const task = await reviewedTask(t, { '.svega.json': overlay, 'large.js': large }, (worktree) => {
    git(worktree, 'config', 'diff.renames', 'false');
    git(worktree, 'mv', 'large.js', 'moved.js');
    writeFiles(worktree, { 'search.test.js': testSource });
  });

  await task.verify();
  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  const { risk } = JSON.parse(preview.stdout);
  assert.equal(risk.tier, 'low');
  assert.equal(risk.decision, 'auto-merge');
});
