import assert from 'node:assert/strict';

import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { inspectHarnessStatuses, installHarnesses, resolveDefaultSvegaBin, uninstallHarnesses } from './harness-installer.js';

import { fixture } from './adapters.test.fixture.js';

test('resolves an absolute default svega binary path and preserves invoking symlinks', async (t) => {
  const root = await fixture(t);
  const bundle = join(root, 'bundle');
  assert.equal(resolveDefaultSvegaBin(bundle, join(root, 'unrelated.js')), 'svega');
  await mkdir(join(bundle, 'bin'), { recursive: true });
  const bundledBin = join(bundle, 'bin', 'svega');
  await writeFile(bundledBin, '#!/usr/bin/env node\n', { mode: 0o755 });
  assert.equal(resolveDefaultSvegaBin(bundle, join(root, 'dist', 'cli.js')), bundledBin);
  const linkedBin = join(root, 'local-bin', 'svega');
  await mkdir(join(root, 'local-bin'), { recursive: true });
  await symlink(bundledBin, linkedBin);
  assert.equal(resolveDefaultSvegaBin(bundle, linkedBin), linkedBin);
});

test('reinstalling hooks upgrades bare-name and duplicated Vega hooks in place without touching user hooks', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  await mkdir(join(bundle, 'bin'), { recursive: true });
  const bundledBin = join(bundle, 'bin', 'svega');
  await writeFile(bundledBin, '#!/usr/bin/env node\n', { mode: 0o755 });
  for (const name of ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve']) {
    await mkdir(join(bundle, 'skills', name), { recursive: true });
    await writeFile(join(bundle, 'skills', name, 'SKILL.md'), '# Fixture');
  }
  const claudeDir = join(home, '.claude');
  const openCodePlugins = join(home, '.config', 'opencode', 'plugins');
  await mkdir(claudeDir, { recursive: true });
  await mkdir(openCodePlugins, { recursive: true });
  const claudeSettings = join(claudeDir, 'settings.json');
  const userHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'user-guard' }] };
  await writeFile(claudeSettings, JSON.stringify({
    hooks: {
      PreToolUse: [
        userHook,
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'svega hook claude' }] },
        { matcher: 'Edit', hooks: [{ type: 'command', command: '/old/bin/svega hook claude' }] },
      ],
    },
  }));
  const openCodeHook = join(openCodePlugins, 'svega-safety.js');
  await installHarnesses({
    homeDir: home, env: { XDG_CONFIG_HOME: join(home, '.config') },
    svegaRoot: bundle, harnesses: ['opencode'], svegaBin: 'svega',
  });
  assert.match(await readFile(openCodeHook, 'utf8'), /spawnSync\("svega"/);

  const options = {
    homeDir: home, env: { XDG_CONFIG_HOME: join(home, '.config') },
    svegaRoot: bundle, harnesses: ['claude', 'opencode'] as const,
  };
  await installHarnesses(options);
  await installHarnesses(options);
  const afterClaude = JSON.parse(await readFile(claudeSettings, 'utf8'));
  assert.equal(afterClaude.hooks.PreToolUse.length, 2);
  assert.deepEqual(afterClaude.hooks.PreToolUse[0], userHook);
  const posixWord = /^[\w./-]+$/.test(bundledBin) ? bundledBin : `'${bundledBin}'`;
  const hookCommand = `${process.platform === 'win32' ? `"${bundledBin}"` : posixWord} hook claude`;
  assert.equal(afterClaude.hooks.PreToolUse[1].hooks[0].command, hookCommand);
  assert.ok((await readFile(openCodeHook, 'utf8')).includes(`spawnSync(${JSON.stringify(bundledBin)}`));

  await installHarnesses({ ...options, svegaBin: '/opt/alt tools/svega' });
  await installHarnesses(options);
  const afterFlip = JSON.parse(await readFile(claudeSettings, 'utf8'));
  assert.equal(afterFlip.hooks.PreToolUse.length, 2);
  assert.equal(afterFlip.hooks.PreToolUse[1].hooks[0].command, hookCommand);
  assert.equal(inspectHarnessStatuses(options).find(({ harness }) => harness === 'claude')?.hookInstalled, true);

  await uninstallHarnesses(options);
  const restored = JSON.parse(await readFile(claudeSettings, 'utf8'));
  assert.deepEqual(restored.hooks.PreToolUse, [userHook]);
  await assert.rejects(readFile(openCodeHook), { code: 'ENOENT' });
});
