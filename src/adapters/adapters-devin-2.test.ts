import assert from 'node:assert/strict';

import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { inspectHarnessStatuses, installHarnesses } from './harness-installer.js';

import { fixture } from './adapters.test.fixture.js';

test('partial skill install and broken symlinks are detected and partial installs are repaired', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  const skills = ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve'];
  for (const name of skills) {
    const dir = join(bundle, 'skills', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `# ${name}\n`);
  }

  const options = { homeDir: home, env: {}, svegaRoot: bundle, harnesses: ['claude'] as const, currentVersion: '0.3.0' };
  await installHarnesses(options);

  await rm(join(home, '.claude', 'skills', 'svega-evolve'), { force: true });
  const partial = inspectHarnessStatuses(options).find(({ harness }) => harness === 'claude');
  assert.equal(partial?.skillsInstalled, 5);
  assert.deepEqual(partial?.missingSkills, ['svega-evolve']);

  const [repaired] = await installHarnesses(options);
  assert.equal(repaired?.skillsInstalled, 6);
  assert.equal(repaired?.missingSkills, undefined);

  const brokenTarget = join(home, 'deleted-skill');
  await rm(join(home, '.claude', 'skills', 'svega-pack'), { force: true });
  await symlink(brokenTarget, join(home, '.claude', 'skills', 'svega-pack'), 'dir');
  const broken = inspectHarnessStatuses(options).find(({ harness }) => harness === 'claude');
  assert.equal(broken?.skillsInstalled, 5);
  assert.deepEqual(broken?.brokenSkills, ['svega-pack']);
});

test('semantic hook verification detects missing or wrong SessionStart hooks and drifted or conflicting OpenCode plugins', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  for (const name of ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve']) {
    await mkdir(join(bundle, 'skills', name), { recursive: true });
    await writeFile(join(bundle, 'skills', name, 'SKILL.md'), `# ${name}\n`);
  }

  const claudeSettingsPath = join(home, '.claude', 'settings.json');
  await mkdir(join(home, '.claude'), { recursive: true });
  const userThirdPartyHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-custom-guard' }] };
  await writeFile(claudeSettingsPath, JSON.stringify({
    theme: 'dark',
    hooks: {
      PreToolUse: [
        userThirdPartyHook,
        { matcher: 'Bash|Shell|Edit|Write|MultiEdit|NotebookEdit|apply_patch', hooks: [{ type: 'command', command: 'svega hook claude' }] },
      ],
      SessionStart: [
        { matcher: 'startup', hooks: [{ type: 'command', command: 'svega hook claude' }] },
      ],
    },
  }, null, 2) + '\n');

  const openCodePluginPath = join(home, '.config', 'opencode', 'plugins', 'svega-safety.js');
  await mkdir(join(home, '.config', 'opencode', 'plugins'), { recursive: true });
  await writeFile(openCodePluginPath, `import { spawnSync } from 'node:child_process';\nexport const Svega = async () => ({ 'tool.execute.before': async () => spawnSync('svega', ['hook', 'claude']) });\n`);

  const options = { homeDir: home, env: {}, svegaRoot: bundle, harnesses: ['claude', 'opencode'] as const, currentVersion: '0.3.0' };
  const before = inspectHarnessStatuses(options);
  const claudeBefore = before.find(({ harness }) => harness === 'claude');
  const openCodeBefore = before.find(({ harness }) => harness === 'opencode');
  assert.equal(claudeBefore?.hookInstalled, false);
  assert.equal(claudeBefore?.sessionStartInstalled, false);
  assert.ok((claudeBefore?.hookDriftReasons?.length ?? 0) > 0);
  assert.equal(openCodeBefore?.hookInstalled, false);
  assert.ok((openCodeBefore?.hookDriftReasons?.length ?? 0) > 0);

  const after = await installHarnesses(options);
  const claudeAfter = after.find(({ harness }) => harness === 'claude');
  const openCodeAfter = after.find(({ harness }) => harness === 'opencode');
  assert.equal(claudeAfter?.hookInstalled, true);
  assert.equal(claudeAfter?.sessionStartInstalled, true);
  assert.equal(openCodeAfter?.hookInstalled, true);

  const repairedClaude = JSON.parse(await readFile(claudeSettingsPath, 'utf8'));
  assert.equal(repairedClaude.theme, 'dark');
  assert.deepEqual(repairedClaude.hooks.PreToolUse[0], userThirdPartyHook);

  const userPlugin = 'export const MyCustomPlugin = async () => ({});\n';
  await writeFile(openCodePluginPath, userPlugin);
  const conflictStatus = inspectHarnessStatuses(options).find(({ harness }) => harness === 'opencode');
  assert.equal(conflictStatus?.hookInstalled, false);
  assert.ok((conflictStatus?.hookConflicts?.length ?? 0) > 0);

  await installHarnesses({ ...options, harnesses: ['opencode'] });
  assert.equal(await readFile(openCodePluginPath, 'utf8'), userPlugin);
});
