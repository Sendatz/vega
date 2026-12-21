import assert from 'node:assert/strict';
import { mkdir, readFile, readlink, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ALL_HARNESSES, inspectHarnessStatuses, installHarnesses, uninstallHarnesses } from './harness-installer.js';
import { fixture } from './adapters.test.fixture.js';

test('round-trips hooks and skills across all harnesses without touching existing settings', async (t) => {
  const home = await fixture(t);
  const svegaRoot = join(home, 'bundle');
  const codexHome = join(home, 'custom-codex');
  const claudeHome = join(home, 'custom-claude');
  const options = {
    homeDir: home, env: { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome },
    svegaRoot, harnesses: ALL_HARNESSES, svegaBin: '/opt/verification tools/svega',
  };
  const skills = ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve'];
  for (const skill of skills) {
    await mkdir(join(svegaRoot, 'skills', skill), { recursive: true });
    await writeFile(join(svegaRoot, 'skills', skill, 'SKILL.md'), '# Fixture');
  }
  const claudePath = join(claudeHome, 'settings.json');
  const codexPath = join(codexHome, 'config.toml');
  const cursorPath = join(home, '.cursor', 'hooks.json');
  const claude = {
    theme: 'dark', hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'user-check' }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'user-stop' }] }],
    },
  };
  const toml = '# Keep comments\nmodel = "user-model"\n\n[mcp_servers.existing]\ncommand = "existing"\n';
  const cursor = { version: 1, hooks: { preToolUse: [], stop: [{ command: 'user-stop' }] } };
  await mkdir(claudeHome);
  await mkdir(codexHome);
  await mkdir(join(home, '.cursor'));
  await writeFile(claudePath, JSON.stringify(claude));
  await writeFile(codexPath, toml);
  await writeFile(cursorPath, JSON.stringify(cursor));

  await installHarnesses({ ...options, dryRun: true });
  assert.equal(await readFile(claudePath, 'utf8'), JSON.stringify(claude));
  const sharedSkill = join(home, '.agents', 'skills', 'svega');
  await assert.rejects(readlink(sharedSkill), { code: 'ENOENT' });
  await mkdir(join(claudeHome, 'skills'));
  const foreign = join(claudeHome, 'skills', 'svega-help');
  const foreignSource = join(home, 'custom-skill');
  await mkdir(foreignSource);
  await symlink(foreignSource, foreign, process.platform === 'win32' ? 'junction' : 'dir');

  await installHarnesses(options);
  await installHarnesses(options);
  const statuses = await inspectHarnessStatuses(options);
  assert.equal(statuses.length, 9);
  for (const status of statuses) {
    assert.equal(status.hookInstalled, true, status.harness);
    assert.equal(status.skillsInstalled, status.harness === 'claude' ? skills.length - 1 : skills.length);
    if (status.hookPath !== undefined) assert.doesNotMatch(await readFile(status.hookPath, 'utf8'), /mcpServers/);
  }
  const installedClaude = JSON.parse(await readFile(claudePath, 'utf8'));
  assert.equal(installedClaude.theme, 'dark');
  assert.equal(installedClaude.hooks.PreToolUse.length, 2);
  assert.deepEqual(installedClaude.hooks.PreToolUse[0], claude.hooks.PreToolUse[0]);
  assert.deepEqual(installedClaude.hooks.Stop, claude.hooks.Stop);
  assert.equal(await readFile(codexPath, 'utf8'), toml);
  const bundledSkill = await realpath(join(svegaRoot, 'skills', 'svega'));
  assert.equal(await realpath(sharedSkill), bundledSkill);

  await uninstallHarnesses({ ...options, harnesses: ['claude'], dryRun: true });
  assert.equal((await inspectHarnessStatuses(options)).find(({ harness }) => harness === 'claude')?.hookInstalled, true);
  await uninstallHarnesses({ ...options, harnesses: ['claude'] });
  assert.equal(await realpath(sharedSkill), bundledSkill);
  await uninstallHarnesses(options);
  assert.deepEqual(JSON.parse(await readFile(claudePath, 'utf8')), claude);
  assert.deepEqual(JSON.parse(await readFile(cursorPath, 'utf8')), cursor);
  assert.equal(await readFile(codexPath, 'utf8'), toml);
  assert.equal(await realpath(foreign), await realpath(foreignSource));
  await assert.rejects(readlink(sharedSkill), { code: 'ENOENT' });
  for (const status of statuses.filter(({ hookPath }) => hookPath !== claudePath && hookPath !== cursorPath)) {
    if (status.hookPath !== undefined) await assert.rejects(readFile(status.hookPath), { code: 'ENOENT' });
  }
});
