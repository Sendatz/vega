import assert from 'node:assert/strict';

import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import type { PreparedMissionRun } from './runners/mission.js';

import { fixture, invoke, missionPackFixture, writeMissionPack } from './cli-ext.test.fixture.js';

test('mission prepare uses packs registered only at the selected base', async (t) => {
  const { cwd, commit, prepare } = missionPackFixture(t);
  const overlay = join(cwd, '.svega.json');
  const pack = join(cwd, 'policy');
  writeFileSync(overlay, JSON.stringify({ packs: ['./policy'] }));
  writeMissionPack(pack, 'STYLE.md');
  writeFileSync(join(pack, 'STYLE.md'), 'Check the selected base convention.\n');
  const base = commit();
  rmSync(overlay);
  commit();

  const job = await prepare('--base', base);
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Check the selected base convention/);
  }
});

test('mission prepare delivers stage-specific procedures from the pack and job worktree', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const pack = join(root, 'pack');
  mkdirSync(pack);
  writeFileSync(join(pack, 'STYLE.md'), 'Document backward compatibility.\n');
  writeFileSync(join(pack, 'PLAN.md'), 'Identify the required pre-build inputs.\n');
  writeFileSync(join(pack, 'VERIFY.md'), 'Check each integration boundary.\n');
  writeFileSync(join(pack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'procedures', name: 'Procedures', scope: 'team',
    conventions: [
      { id: 'pack-style', path: '${packDir}/STYLE.md', stage: 'any', repoMatch: 'repo' },
      { id: 'other-style', path: 'STYLE.md', stage: 'any', repoMatch: 'different-repo' },
    ],
    skills: [
      { id: 'plan', path: 'PLAN.md', stage: 'pre-build', required: true },
      { id: 'verify', path: 'VERIFY.md', stage: 'post-build', required: true, repoMatch: 'repo' },
      { id: 'other-skill', path: 'VERIFY.md', stage: 'any', required: true, repoMatch: 'different-repo' },
    ],
  }));
  const added = await invoke('pack', 'add', pack, ...options);
  assert.equal(added.code, 0, added.stderr);
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({
    conventions: [{ id: 'checkout-style', path: 'CHECKOUT.md', stage: 'pre-build' }],
  }));
  writeFileSync(join(cwd, 'CHECKOUT.md'), 'Record the reason for each retry.\n');
  const skills = {
    codereview: 'Validate the integration contracts.',
    cleanup: 'Remove artifacts after the build.',
    translations: 'Update the localization glossary.',
  };
  for (const [name, content] of Object.entries(skills)) {
    const folder = join(cwd, '.claude/skills', name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'SKILL.md'), `${content}\n`);
  }
  git('add', '.svega.json', 'CHECKOUT.md', '.claude');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add checkout convention');

  const prepared = await invoke('mission', 'prepare', '--prompt', 'Review the project', ...options);
  assert.equal(prepared.code, 0, prepared.stderr);
  const { jobs: [job] }: PreparedMissionRun = JSON.parse(prepared.stdout);
  assert.ok(job);
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Document backward compatibility/);
    assert.match(prompt, /Record the reason for each retry/);
    assert.ok(prompt.includes(join(job.worktreePath, 'CHECKOUT.md')));
    assert.ok(!prompt.includes(join(realpathSync(cwd), 'CHECKOUT.md')));
    assert.match(prompt, /Skill .*translations.*optional/);
    assert.doesNotMatch(prompt, /Update the localization glossary/);
    assert.doesNotMatch(prompt, /Convention other-style|Skill other-skill/);
  }
  assert.match(job.builderPrompt, /Skill plan.*pre-build.*required/);
  assert.match(job.builderPrompt, /Identify the required pre-build inputs/);
  assert.match(job.builderPrompt, /Remove artifacts after the build/);
  assert.ok(job.builderPrompt.includes(join(job.worktreePath, '.claude/skills/cleanup/SKILL.md')));
  assert.doesNotMatch(job.builderPrompt, /Skill verify|Skill .*codereview/);
  assert.match(job.verifierPrompt, /Skill verify.*post-build.*required/);
  assert.match(job.verifierPrompt, /Check each integration boundary/);
  assert.match(job.verifierPrompt, /Validate the integration contracts/);
  assert.ok(job.verifierPrompt.includes(join(job.worktreePath, '.claude/skills/codereview/SKILL.md')));
  assert.doesNotMatch(job.verifierPrompt, /Skill plan|Skill .*cleanup/);
});
