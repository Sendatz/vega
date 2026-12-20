import assert from 'node:assert/strict';

import { mkdir, readFile, readlink, realpath, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { detectInstalledHarnesses, inspectHarnessStatuses, installHarnesses, uninstallHarnesses } from './harness-installer.js';

import { evaluateHookEvent, parseHookPayload } from './hook-bridge.js';

import { fixture } from './adapters.test.fixture.js';

test('inspectHarnessStatuses flags legacy v1-only svega-safety.js as drifted and installHarnesses upgrades it in-place', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  for (const name of ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve']) {
    await mkdir(join(bundle, 'skills', name), { recursive: true });
    await writeFile(join(bundle, 'skills', name, 'SKILL.md'), `# ${name}\n`);
  }

  const openCodePluginPath = join(home, '.config', 'opencode', 'plugins', 'svega-safety.js');
  await mkdir(join(home, '.config', 'opencode', 'plugins'), { recursive: true });
  const legacyV1Plugin = `import { spawnSync } from 'node:child_process';

export const Svega = async ({ directory }) => ({
  'tool.execute.before': async ({ tool }, { args }) => {
    if (!['bash', 'write', 'edit', 'apply_patch'].includes(tool)) return;
    const payload = {
      tool_name: tool,
      tool_input: { ...args, command: args.command ?? args.patchText, file_path: args.filePath },
      cwd: directory
    };
    const result = spawnSync("svega", ['hook', 'claude'], {
      input: JSON.stringify(payload), encoding: 'utf8'
    });
    if (result.status !== 0) throw new Error(result.stderr?.trim() || result.error?.message || 'Svega hook failed');
  }
});
`;
  await writeFile(openCodePluginPath, legacyV1Plugin);

  const options = {
    homeDir: home,
    env: { XDG_CONFIG_HOME: join(home, '.config') },
    svegaRoot: bundle,
    harnesses: ['opencode'] as const,
    svegaBin: 'svega',
  };

  const before = inspectHarnessStatuses(options).find(({ harness }) => harness === 'opencode');
  assert.equal(before?.hookInstalled, false);
  assert.ok((before?.hookDriftReasons?.length ?? 0) > 0);
  assert.equal(before?.hookConflicts?.length ?? 0, 0);

  const afterInstall = (await installHarnesses(options)).find(({ harness }) => harness === 'opencode');
  assert.equal(afterInstall?.hookInstalled, true);
  assert.equal(afterInstall?.hookDriftReasons?.length ?? 0, 0);
  assert.equal(afterInstall?.hookConflicts?.length ?? 0, 0);

  const upgradedContent = await readFile(openCodePluginPath, 'utf8');
  assert.match(upgradedContent, /export default \{[\s\S]*id: 'svega-safety'[\s\S]*'execute\.before'/);
  assert.match(upgradedContent, /export const Svega = async/);

  const afterInspect = inspectHarnessStatuses(options).find(({ harness }) => harness === 'opencode');
  assert.equal(afterInspect?.hookInstalled, true);
  assert.equal(afterInspect?.hookDriftReasons?.length ?? 0, 0);
  assert.equal(afterInspect?.hookConflicts?.length ?? 0, 0);
});

test('Devin CLI hook bridge parses exec, write, edit, and create_file and blocks force-push', () => {
  assert.deepEqual(parseHookPayload('devin', JSON.stringify({
    tool_name: 'exec', tool_input: { command: 'git push --force origin main' }, cwd: '/checkout',
  })), { kind: 'bash', command: 'git push --force origin main', cwd: '/checkout' });
  assert.deepEqual(parseHookPayload('devin', JSON.stringify({
    tool_name: 'write', tool_input: { path: 'src/app.ts' }, cwd: '/checkout',
  })), { kind: 'write', filePath: 'src/app.ts', cwd: '/checkout' });
  assert.deepEqual(parseHookPayload('devin', JSON.stringify({
    tool_name: 'edit', tool_input: { file_path: 'src/app.ts' }, cwd: '/checkout',
  })), { kind: 'write', filePath: 'src/app.ts', cwd: '/checkout' });
  assert.deepEqual(parseHookPayload('devin', JSON.stringify({
    tool_name: 'create_file', tool_input: { file_path: 'src/new.ts' }, cwd: '/checkout',
  })), { kind: 'write', filePath: 'src/new.ts', cwd: '/checkout' });

  const blocked = evaluateHookEvent({
    harness: 'devin',
    fallbackCwd: '/checkout',
    rawJson: JSON.stringify({
      tool_name: 'exec',
      tool_input: { command: 'git push --force origin main' },
    }),
  });
  assert.equal(blocked.allow, false);
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.stdout, undefined);
  assert.match(blocked.stderr ?? '', /core\/no-force-push.*\[locked\]/);
});

test('Devin CLI detects via config dir and round-trips config.json preserving existing keys', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  const skills = ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve'];
  for (const skill of skills) {
    await mkdir(join(bundle, 'skills', skill), { recursive: true });
    await writeFile(join(bundle, 'skills', skill, 'SKILL.md'), '# Fixture\n');
  }

  const xdgConfigHome = join(home, 'xdg');
  const devinRoot = join(xdgConfigHome, 'devin');
  await mkdir(devinRoot, { recursive: true });
  const envWithDir = { HOME: home, XDG_CONFIG_HOME: xdgConfigHome, PATH: '' };
  assert.deepEqual(detectInstalledHarnesses(home, envWithDir), ['devin']);

  const configPath = join(devinRoot, 'config.json');
  const originalConfig = {
    version: 3,
    devin: { telemetry: false },
    shell: { default: '/bin/zsh' },
    theme_mode: 'dark',
    agent: { model: 'default' },
  };
  const originalBytes = JSON.stringify(originalConfig, null, 2) + '\n';
  await writeFile(configPath, originalBytes);

  const options = {
    homeDir: home,
    env: envWithDir,
    svegaRoot: bundle,
    harnesses: ['devin'] as const,
    svegaBin: '/opt/svega',
  };

  await installHarnesses(options);
  await installHarnesses(options);

  const installedStatus = inspectHarnessStatuses(options).find(({ harness }) => harness === 'devin');
  assert.equal(installedStatus?.detected, true);
  assert.equal(installedStatus?.hookInstalled, true);
  assert.equal(installedStatus?.sessionStartInstalled, true);
  assert.equal(installedStatus?.hookPath, configPath);
  assert.equal(installedStatus?.skillsInstalled, skills.length);

  const written = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(written.version, 3);
  assert.deepEqual(written.devin, originalConfig.devin);
  assert.deepEqual(written.shell, originalConfig.shell);
  assert.equal(written.theme_mode, 'dark');
  assert.deepEqual(written.agent, originalConfig.agent);
  assert.equal(written.hooks.PreToolUse.length, 1);
  assert.match(written.hooks.PreToolUse[0].matcher, /\bexec\b/);
  assert.match(written.hooks.PreToolUse[0].matcher, /\bedit\b/);
  assert.match(written.hooks.PreToolUse[0].matcher, /\bwrite\b/);
  assert.equal(written.hooks.PreToolUse[0].hooks[0].command, '/opt/svega hook devin');
  assert.equal(written.hooks.SessionStart.length, 1);
  assert.equal(written.hooks.SessionStart[0].matcher, 'startup');
  assert.equal(written.hooks.SessionStart[0].hooks[0].command, '/opt/svega hook session-start devin');

  assert.equal(await realpath(join(devinRoot, 'skills', 'svega')), await realpath(join(bundle, 'skills', 'svega')));
  assert.equal(await realpath(join(home, '.agents', 'skills', 'svega')), await realpath(join(bundle, 'skills', 'svega')));

  await uninstallHarnesses(options);
  assert.equal(await readFile(configPath, 'utf8'), originalBytes);
  await assert.rejects(readlink(join(devinRoot, 'skills', 'svega')), { code: 'ENOENT' });
  await assert.rejects(readlink(join(home, '.agents', 'skills', 'svega')), { code: 'ENOENT' });

  const afterUninstall = inspectHarnessStatuses(options).find(({ harness }) => harness === 'devin');
  assert.equal(afterUninstall?.hookInstalled, false);
  assert.equal(afterUninstall?.sessionStartInstalled, false);
  assert.equal(afterUninstall?.skillsInstalled, 0);
});
