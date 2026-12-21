import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-ext.test.fixture.js';
import type { PreparedMissionRun } from './runners/mission.js';

test('mission prepare discovers procedures at the selected base', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const build = '.claude/skills/cleanup/SKILL.md';
  const review = '.claude/skills/code-review/SKILL.md';
  const convention = 'CONTRIBUTING.md';
  mkdirSync(join(cwd, '.claude/skills/cleanup'), { recursive: true });
  mkdirSync(join(cwd, '.claude/skills/code-review'), { recursive: true });
  writeFileSync(join(cwd, build), 'Clean up the build artifacts.\n');
  writeFileSync(join(cwd, review), 'Review the interface changes.\n');
  writeFileSync(join(cwd, convention), 'Document public invariants.\n');
  git('add', '.claude', convention);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add procedures');
  const base = git('rev-parse', 'HEAD').toString().trim();
  git('rm', '-r', '.claude', convention);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Remove procedures');

  const prepared = await invoke('mission', 'prepare', '--base', base, '--prompt', 'Review the project', '--cwd', cwd, '--home', home, '--json');
  assert.equal(prepared.code, 0, prepared.stderr);
  const { jobs: [job] }: PreparedMissionRun = JSON.parse(prepared.stdout);
  assert.ok(job);
  assert.equal(job.baseSha, base);
  assert.match(job.builderPrompt, /Clean up the build artifacts/);
  assert.match(job.verifierPrompt, /Review the interface changes/);
  assert.ok(job.builderPrompt.includes(join(job.worktreePath, build)));
  assert.ok(job.verifierPrompt.includes(join(job.worktreePath, review)));
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Document public invariants/);
    assert.ok(prompt.includes(join(job.worktreePath, convention)));
  }
});
