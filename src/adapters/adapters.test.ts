import assert from 'node:assert/strict';

import { mkdir, readFile, readlink, realpath, symlink, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { ALL_HARNESSES, inspectHarnessStatuses, installHarnesses, SESSION_START_HARNESSES, uninstallHarnesses } from './harness-installer.js';

import { generateScheduleArtifact } from './schedules.js';

import { fixture } from './adapters.test.fixture.js';

import { execFileSync } from 'node:child_process';

import { pathToFileURL } from 'node:url';

import { createIsolatedWorktree, removeIsolatedWorktree } from './orchestrators.js';

import { execGit } from '../core/git.js';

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

test('creates Git worktrees under the cache and preserves dirty job files', async (t) => {
  const root = await fixture(t);
  const repoRoot = join(root, 'repo');
  const cacheRoot = join(root, 'cache');
  await mkdir(repoRoot);
  await execGit(repoRoot, ['init', '-b', 'main']);
  await writeFile(join(repoRoot, 'example.txt'), 'base');
  await execGit(repoRoot, ['add', '.']);
  await execGit(repoRoot, ['-c', 'user.name=Svega', '-c', 'user.email=svega@example.test', 'commit', '-m', 'Base']);
  await execGit(repoRoot, ['tag', 'baseline']);
  await writeFile(join(repoRoot, 'example.txt'), 'dirty source');

  await assert.rejects(createIsolatedWorktree({ repoRoot, cacheRoot, jobId: '../escape' }), /job ID/i);
  await assert.rejects(createIsolatedWorktree({ repoRoot, cacheRoot: join(repoRoot, 'cache'), jobId: 'nested' }), /outside/i);
  await assert.rejects(readFile(join(repoRoot, 'cache')), { code: 'ENOENT' });

  const job = { repoRoot, cacheRoot, jobId: 'audit-42', baseRef: 'baseline' };
  const handle = await createIsolatedWorktree(job);
  t.after(() => removeIsolatedWorktree(handle, { deleteBranch: true }).catch(() => {}));
  assert.equal(handle.worktreeRoot, join(await realpath(cacheRoot), 'worktrees', 'audit-42'));
  assert.equal(await readFile(join(handle.worktreeRoot, 'example.txt'), 'utf8'), 'base');
  assert.equal(await readFile(join(repoRoot, 'example.txt'), 'utf8'), 'dirty source');
  assert.match(await execGit(handle.worktreeRoot, ['branch', '--show-current']), /svega\/audit-42/);
  await assert.rejects(createIsolatedWorktree(job));

  await writeFile(join(handle.worktreeRoot, 'example.txt'), 'job edit');
  await assert.rejects(removeIsolatedWorktree(handle, { deleteBranch: true }), /modified|dirty/i);
  assert.equal(await readFile(join(handle.worktreeRoot, 'example.txt'), 'utf8'), 'job edit');
  await execGit(handle.worktreeRoot, ['restore', 'example.txt']);
  await removeIsolatedWorktree(handle, { deleteBranch: true });
  await removeIsolatedWorktree(handle, { deleteBranch: true });
  assert.doesNotMatch(await execGit(repoRoot, ['worktree', 'list']), /audit-42/);
  assert.doesNotMatch(await execGit(repoRoot, ['branch', '--list']), /audit-42/);
  assert.equal(await execGit(repoRoot, ['status', '--porcelain']), ' M example.txt\n');
});

test('rejects worktree cache paths inside linked worktrees or symlinked locks without writing', async (t) => {
  const root = await fixture(t);
  const repoRoot = join(root, 'repo');
  const linked = join(root, 'linked-wt');
  const escapedCache = join(root, 'escaped-cache');
  await mkdir(repoRoot);
  await execGit(repoRoot, ['init', '-b', 'main']);
  await writeFile(join(repoRoot, 'example.txt'), 'base');
  await execGit(repoRoot, ['add', '.']);
  await execGit(repoRoot, ['-c', 'user.name=Svega', '-c', 'user.email=svega@example.test', 'commit', '-m', 'Base']);
  await execGit(repoRoot, ['worktree', 'add', '-b', 'feat/linked', linked]);

  await assert.rejects(
    createIsolatedWorktree({ repoRoot, cacheRoot: join(linked, '.bad-cache'), jobId: 'linked-escape' }),
    /outside/i,
  );
  await assert.rejects(realpath(join(linked, '.bad-cache')), { code: 'ENOENT' });

  await mkdir(escapedCache);
  await symlink(join(repoRoot, 'escaped-locks'), join(escapedCache, 'locks'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    createIsolatedWorktree({ repoRoot, cacheRoot: escapedCache, jobId: 'symlink-locks' }),
    /outside/i,
  );
  await assert.rejects(realpath(join(repoRoot, 'escaped-locks')), { code: 'ENOENT' });
});

test('Docker setup emits a runnable crontab line without literal shell quotes', async (t) => {
  const root = await fixture(t);
  const { content } = generateScheduleArtifact({
    target: 'docker', mode: 'full-check', repoRoot: root, hour: 3, minute: 15,
  });
  const setup = content.split('\n').find((line) => line.trimStart().startsWith('printf '));
  assert.ok(setup);
  const line = setup.trim().replace(' > /etc/crontabs/root', '');
  const crontab = execFileSync('sh', ['-ec', line], { cwd: root, encoding: 'utf8' });
  assert.equal(crontab, '15 3 * * * cd /repo && SVEGA_CACHE_DIR=/var/cache/svega svega check --full\n');
});

test('installer registers SessionStart only for claude, codex, gemini, and devin and restores pre-existing files byte-identically', async (t) => {
  assert.deepEqual([...SESSION_START_HARNESSES], ['claude', 'codex', 'gemini', 'devin']);
  const home = await fixture(t);
  const svegaRoot = join(home, 'bundle');
  for (const skill of ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve']) {
    await mkdir(join(svegaRoot, 'skills', skill), { recursive: true });
    await writeFile(join(svegaRoot, 'skills', skill, 'SKILL.md'), '# Fixture');
  }

  const claudeDir = join(home, '.claude');
  await mkdir(claudeDir, { recursive: true });
  const claudeSettingsPath = join(claudeDir, 'settings.json');
  const originalClaudeBytes = '{"hooks":{"SessionStart":[{"matcher":"startup","hooks":[{"type":"command","command":"user-start"}]}]}}\n';
  await writeFile(claudeSettingsPath, originalClaudeBytes);

  const options = { homeDir: home, env: { HOME: home }, svegaRoot, harnesses: ALL_HARNESSES, svegaBin: '/opt/svega' };
  await installHarnesses(options);
  await installHarnesses(options);

  const statuses = inspectHarnessStatuses(options);
  for (const status of statuses) {
    if (status.harness === 'claude' || status.harness === 'codex' || status.harness === 'gemini' || status.harness === 'devin') {
      assert.equal(status.sessionStartInstalled, true, status.harness);
      assert.ok(status.hookPath !== undefined);
      const parsed = JSON.parse(await readFile(status.hookPath, 'utf8'));
      const entries = parsed.hooks.SessionStart;
      assert.ok(Array.isArray(entries), status.harness);
      const vegaEntries = entries.filter((entry: { hooks?: { command?: string }[] }) =>
        entry.hooks?.[0]?.command === `/opt/svega hook session-start ${status.harness}`);
      assert.equal(vegaEntries.length, 1, status.harness);
      assert.deepEqual(Object.keys(vegaEntries[0]).sort(), ['hooks', 'matcher']);
      assert.equal(vegaEntries[0].matcher, 'startup');
      assert.deepEqual(Object.keys(vegaEntries[0].hooks[0]).sort(), ['command', 'type']);
    } else {
      assert.equal(status.sessionStartInstalled, undefined, status.harness);
      if (status.hookPath !== undefined) {
        const text = await readFile(status.hookPath, 'utf8');
        assert.doesNotMatch(text, /SessionStart|sessionStart|session-start/);
      }
    }
  }

  await uninstallHarnesses(options);
  assert.equal(await readFile(claudeSettingsPath, 'utf8'), originalClaudeBytes);
});

test('generated OpenCode plugin exports v2 default definition and preserves v1 Svega export', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  for (const name of ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve']) {
    await mkdir(join(bundle, 'skills', name), { recursive: true });
    await writeFile(join(bundle, 'skills', name, 'SKILL.md'), `# ${name}\n`);
  }

  const svegaBin = join(process.cwd(), 'bin', 'svega');
  await installHarnesses({
    homeDir: home,
    env: { XDG_CONFIG_HOME: join(home, '.config') },
    svegaRoot: bundle,
    harnesses: ['opencode'],
    svegaBin,
  });

  const openCodePluginPath = join(home, '.config', 'opencode', 'plugins', 'svega-safety.js');
  const imported: unknown = await import(`${pathToFileURL(openCodePluginPath).href}?t=${Date.now()}`);
  assert.equal(typeof imported, 'object');
  assert.ok(imported !== null);

  const mod = imported as {
    readonly default?: {
      readonly id?: unknown;
      readonly setup?: (ctx: {
        readonly location: { readonly directory: string };
        readonly tool: {
          readonly hook: (
            name: string,
            handler: (event: { readonly tool: string; readonly input: unknown }) => void,
          ) => void;
        };
      }) => Promise<void>;
    };
    readonly Svega?: (opts?: { readonly directory?: string }) => Promise<{
      readonly 'tool.execute.before'?: (
        meta: { readonly tool: string },
        payload: { readonly args: unknown },
      ) => Promise<void>;
    }>;
  };

  assert.equal(mod.default?.id, 'svega-safety');
  assert.equal(typeof mod.default?.setup, 'function');

  let registeredName: string | undefined;
  let executeBefore: ((event: { readonly tool: string; readonly input: unknown }) => void) | undefined;
  await mod.default?.setup?.({
    location: { directory: process.cwd() },
    tool: {
      hook(name, handler) {
        registeredName = name;
        executeBefore = handler;
      },
    },
  });

  assert.equal(registeredName, 'execute.before');
  assert.equal(typeof executeBefore, 'function');

  assert.throws(() => {
    executeBefore?.({ tool: 'shell', input: { command: 'git push --force' } });
  }, Error);
  assert.doesNotThrow(() => {
    executeBefore?.({ tool: 'shell', input: { command: 'git status' } });
  });
  assert.doesNotThrow(() => {
    executeBefore?.({ tool: 'read', input: { filePath: 'README.md' } });
  });
  assert.doesNotThrow(() => {
    executeBefore?.({ tool: 'shell', input: null });
  });

  assert.equal(typeof mod.Svega, 'function');
  const v1 = await mod.Svega?.({ directory: process.cwd() });
  assert.equal(typeof v1?.['tool.execute.before'], 'function');
  await assert.rejects(async () => {
    await v1?.['tool.execute.before']?.({ tool: 'bash' }, { args: { command: 'git push --force' } });
  }, Error);
  await assert.doesNotReject(async () => {
    await v1?.['tool.execute.before']?.({ tool: 'bash' }, { args: { command: 'git status' } });
  });
});
