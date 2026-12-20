import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-pure.test.fixture.js';
import type { PreparedMissionRun } from './runners/mission.js';

test('mission prepare delivers discovered repository conventions from the job worktree', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const convention = '.claude/rules/comments.md';
  mkdirSync(join(cwd, '.claude/rules'), { recursive: true });
  writeFileSync(join(cwd, convention), 'Explain public invariants in comments.\n');
  git('add', convention);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add comment conventions');
  writeFileSync(join(cwd, convention), 'Only present in the source checkout.\n');

  const prepared = await invoke('mission', 'prepare', '--prompt', 'Review the project', '--cwd', cwd, '--home', home, '--json');
  assert.equal(prepared.code, 0, prepared.stderr);
  const { jobs: [job] }: PreparedMissionRun = JSON.parse(prepared.stdout);
  assert.ok(job);
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Explain public invariants in comments/);
    assert.match(prompt, /Follow explicit user instructions and locked governance rules/);
    assert.match(prompt, /Among instructions of equal authority, target repository conventions take precedence over generic external style advice/);
    assert.ok(prompt.includes(join(job.worktreePath, convention)));
    assert.ok(!prompt.includes(join(cwd, convention)));
    assert.doesNotMatch(prompt, /Only present in the source checkout/);
  }
});

test('baseline and log expose gate state from the external cache', async (t) => {
  const { cwd, home, git } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const preview = await invoke('baseline', '--update', '--dry-run', ...options);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /"dryRun": true/);
  assert.deepEqual(readdirSync(home), []);
  const updated = await invoke('baseline', '--update', ...options);
  assert.equal(updated.code, 0, updated.stderr);
  assert.match(updated.stdout, /"fingerprints": \[\]/);
  const checked = await invoke('check', ...options);
  assert.equal(checked.code, 0, checked.stderr);
  const logged = await invoke('log', '--limit', '1', ...options);
  assert.equal(logged.code, 0, logged.stderr);
  assert.match(logged.stdout, /"status": "pass"/);
  assert.equal(git('status', '--porcelain').toString(), '');
});
