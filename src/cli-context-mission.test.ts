import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-pure.test.fixture.js';

test('context JSON reports the repository, active policy, and discovered ecosystem', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.agents/skills/poteto-mode'), { recursive: true });
  writeFileSync(join(home, '.agents/skills/poteto-mode/SKILL.md'), '# Pstack');
  writeFileSync(join(cwd, 'AGENTS.md'), '# Repository conventions');
  const result = await invoke('context', '--cwd', cwd, '--home', home, '--no-pstack', '--json');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /"enabled": false/);
  assert.match(result.stdout, /"detected": true/);
  assert.match(result.stdout, /"lockedRuleIds": \[/);
  assert.match(result.stdout, /Repository conventions/);
  assert.match(result.stdout, /"baseRef": "HEAD"/);
  assert.match(result.stdout, new RegExp(`"baseSha": "${git('rev-parse', 'HEAD').toString().trim()}"`));
  assert.match(result.stdout, /"changedFiles":\s*\[\s*"AGENTS.md"\s*\]/);
  for (const key of ['repo', 'pstack', 'policy', 'conventions', 'repoSkills', 'extensions', 'skills', 'harnesses', 'routing', 'orchestrators', 'execution', 'outcomes']) {
    assert.match(result.stdout, new RegExp(`"${key}":`));
  }
});

test('mission prepare requires distinct verifier by default and injects worker.md prompts', async (t) => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(home, '.claude'));
  const rejected = await invoke('mission', 'prepare', '--prompt', 'Do work', '--cwd', cwd, '--home', home, '--json');
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /--allow-same-verifier/);

  const allowed = await invoke('mission', 'prepare', '--prompt', 'Do work', '--allow-same-verifier', '--cwd', cwd, '--home', home, '--json');
  assert.equal(allowed.code, 0, allowed.stderr);

  mkdirSync(join(home, '.codex'));
  const distinct = await invoke('mission', 'prepare', '--prompt', 'Do work', '--cwd', cwd, '--home', home, '--json');
  assert.equal(distinct.code, 0, distinct.stderr);
  const run = JSON.parse(distinct.stdout);
  const builderFirstLine = String(run.jobs[0].builderPrompt).split('\n')[0];
  const verifierFirstLine = String(run.jobs[0].verifierPrompt).split('\n')[0];
  assert.ok(builderFirstLine?.startsWith('Read ') && builderFirstLine.endsWith('worker.md before anything else. You are the builder.'));
  assert.ok(verifierFirstLine?.startsWith('Read ') && verifierFirstLine.endsWith('worker.md before anything else. You are the verifier.'));
  assert.match(String(run.jobs[0].verifierPrompt), /command, expected, observed/);
});
