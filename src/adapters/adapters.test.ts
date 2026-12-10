import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { ALL_HARNESSES, computeSkillTreeHash, detectInstalledHarnesses, inspectHarnessStatuses, installHarnesses, resolveDefaultSvegaBin, SESSION_START_HARNESSES, uninstallHarnesses } from './harness-installer.js';
import { ALL_ORCHESTRATORS, createIsolatedWorktree, detectOrchestrators, executionSpawn, formatOrchestratorStatusText, removeIsolatedWorktree, renderOrchestratorIntegration, resolveExecutionRoute } from './orchestrators.js';
import { generateScheduleArtifact, isScheduleMode, isScheduleTarget } from './schedules.js';
import { execGit } from '../core/git.js';
import { mergePolicyPacks } from '../core/policy-pack.js';
import { createDefaultProjectScopeConfig } from '../core/project-config.js';
import { evaluateHookEvent, parseHookPayload, parseSessionStartCwd, renderHookVerdict, renderSessionStart, runHookBridgeCli, scopePolicyForHook } from './hook-bridge.js';

test('normalizes shell and write hook payloads from all five bridge harnesses', () => {
  assert.deepEqual(parseHookPayload('claude', JSON.stringify({
    tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: '/checkout',
  })), { kind: 'bash', command: 'git status', cwd: '/checkout' });
  assert.deepEqual(parseHookPayload('codex', JSON.stringify({
    tool_name: 'apply_patch', tool_input: {
      command: '*** Begin Patch\n*** Update File: old.ts\n*** Move to: new.ts\n*** Delete File: obsolete.ts\n*** End Patch',
    }, cwd: '/checkout',
  })), { kind: 'write', filePath: 'old.ts', additionalPaths: ['new.ts', 'obsolete.ts'], cwd: '/checkout' });
  assert.deepEqual(parseHookPayload('cursor', JSON.stringify({
    hook_event_name: 'beforeShellExecution', command: 'git status', workspace_roots: ['/checkout'],
  })), { kind: 'bash', command: 'git status', cwd: '/checkout' });
  assert.deepEqual(parseHookPayload('build', JSON.stringify({
    toolName: 'Write', toolInput: { path: 'src/index.ts' }, workspaceRoot: '/checkout',
  })), { kind: 'write', filePath: 'src/index.ts', cwd: '/checkout' });
  assert.deepEqual(parseHookPayload('gemini', JSON.stringify({
    tool_name: 'replace', tool_input: { file_path: 'src/index.ts' },
  })), { kind: 'write', filePath: 'src/index.ts' });
  assert.deepEqual(parseHookPayload('devin', JSON.stringify({
    tool_name: 'exec', tool_input: { command: 'git status' }, cwd: '/checkout',
  })), { kind: 'bash', command: 'git status', cwd: '/checkout' });
  assert.deepEqual(parseHookPayload('devin', JSON.stringify({
    tool_name: 'create_file', tool_input: { file_path: 'src/new.ts' }, cwd: '/checkout',
  })), { kind: 'write', filePath: 'src/new.ts', cwd: '/checkout' });
  assert.equal(parseHookPayload('claude', '{"tool_name":"Read","tool_input":{"file_path":"file"}}'), undefined);
  assert.equal(parseHookPayload('claude', '{'), undefined);
});

test('blocks every protected patch path and identifies a locked pack outside managed scope', () => {
  const policy = mergePolicyPacks([{
    source: 'test',
    manifest: {
      version: 1, id: 'shared', name: 'Shared', scope: 'team',
      guard: {
        protectedPaths: [{
          id: 'generated', pattern: '**/generated.ts', reason: 'Generated file',
          suggestedCommand: 'npm run generate', enforce: 'locked',
        }],
        blockedCommands: [{ id: 'preview', match: '^preview$', isRegex: true, reason: 'Preview', suggestedCommand: 'verify' }],
      },
    },
  }]);
  const scopeConfig = createDefaultProjectScopeConfig();
  const block = evaluateHookEvent({
    harness: 'codex', fallbackCwd: '/checkout', policy, scopeConfig,
    rawJson: JSON.stringify({
      tool_name: 'apply_patch', tool_input: { command: '*** Update File: safe.ts\n*** Add File: generated.ts' },
    }),
  });
  assert.equal(block.allow, false);
  assert.equal(block.exitCode, 2);
  assert.match(block.stderr ?? '', /generated.*shared.*team.*\[locked\].*Generated file.*npm run generate/);
  const shell = (command: string) => evaluateHookEvent({
    harness: 'claude', fallbackCwd: '/checkout', policy, scopeConfig,
    rawJson: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
  });
  assert.equal(shell('preview').allow, true);
  assert.equal(shell('git push --force').exitCode, 2);
  assert.equal(evaluateHookEvent({
    harness: 'claude', fallbackCwd: '/checkout', policy, scopeConfig: { ...scopeConfig, includeDirs: ['/checkout'] },
    rawJson: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'preview' } }),
  }).allow, false);
});

test('roots evolved write rules at the Git top level for absolute hook paths', async (t) => {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const root = await mkdtemp(join(cache, 'hook-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const cwd = join(repo, 'nested');
  await mkdir(cwd, { recursive: true });
  await execGit(repo, ['init', '-q']);
  const rule = { reason: 'Requires review', suggestedCommand: 'verify', enforce: 'locked' } as const;
  const policy = mergePolicyPacks([{
    source: 'test',
    manifest: { version: 1, id: 'evolved', name: 'Evolved', scope: 'project', guard: { protectedPaths: [
      { ...rule, id: 'config', pattern: 'app.config.ts', matchMode: 'exact' },
      { ...rule, id: 'migrations', pattern: 'db/migrations', matchMode: 'prefix' },
    ] } },
  }]);
  const evaluate = (filePath: string) => evaluateHookEvent({
    harness: 'claude', fallbackCwd: cwd, policy,
    rawJson: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: filePath } }),
  });
  const config = evaluate(join(repo, 'app.config.ts'));
  assert.equal(config.allow, false);
  assert.equal(config.verdict.ruleId, 'config');
  const migration = evaluate(join(repo, 'db/migrations/001.sql'));
  assert.equal(migration.allow, false);
  assert.equal(migration.verdict.ruleId, 'migrations');
  assert.equal(evaluate(join(root, 'repo-sibling/app.config.ts')).allow, true);
  assert.equal(evaluate(join(root, 'repo-sibling/db/migrations/001.sql')).allow, true);
});

test('writes blocking output using each hook protocol and returns its exit status', async () => {
  const cases = [
    ['claude', '', undefined],
    ['codex', '', undefined],
    ['cursor', 'permission', 'deny'],
    ['build', 'decision', 'deny'],
    ['gemini', 'decision', 'deny'],
    ['devin', '', undefined],
  ] as const;
  for (const [harness, field, value] of cases) {
    const raw = '{"tool_name":"Bash","tool_input":{"command":"git push --force"}}';
    const stdin = Readable.from([Buffer.from(raw.slice(0, 20)), Buffer.from(raw.slice(20))]);
    let stdout = '';
    let stderr = '';
    const status = await runHookBridgeCli(harness, {
      stdin, stdout: (data: string) => { stdout += data; }, stderr: (data: string) => { stderr += data; },
    });
    assert.equal(status, 2);
    assert.match(stderr, /core\/no-force-push.*\[locked\]/);
    if (field) assert.equal(JSON.parse(stdout)[field], value);
    else assert.equal(stdout, '');
  }
});

async function fixture(t: TestContext): Promise<string> {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const root = await mkdtemp(join(cache, 'adapters-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('detects harnesses by their user configuration and honors directory overrides', async (t) => {
  const home = await fixture(t);
  const env = {
    CLAUDE_CONFIG_DIR: join(home, 'custom-claude'), CODEX_HOME: join(home, 'custom-codex'),
    GEMINI_CLI_HOME: join(home, 'custom-gemini'), XDG_CONFIG_HOME: join(home, 'xdg'), PATH: '',
  };
  await Promise.all([
    mkdir(join(home, '.claude')), mkdir(env.CODEX_HOME), mkdir(join(env.GEMINI_CLI_HOME, '.gemini'), { recursive: true }),
    mkdir(join(env.XDG_CONFIG_HOME, 'opencode'), { recursive: true }), mkdir(join(home, '.t3')),
  ]);
  assert.equal(ALL_HARNESSES.length, 9);
  assert.deepEqual(await detectInstalledHarnesses(home, env), ['opencode', 'codex', 'gemini', 't3']);
  await mkdir(env.CLAUDE_CONFIG_DIR);
  assert.deepEqual(await detectInstalledHarnesses(home, env), ['opencode', 'claude', 'codex', 'gemini', 't3']);
});

test('detects Windows harness shims before a user configuration exists', async (t) => {
  const home = await fixture(t);
  const bin = join(home, 'program files');
  await mkdir(bin);
  await writeFile(join(bin, 'cursor-agent.CMD'), '');
  await writeFile(join(bin, 'claude.COM'), '');
  await writeFile(join(bin, 'devin.CMD'), '');
  const platform = process.platform;
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const env = { Path: `"${bin}"`, PATHEXT: '.COM;.CMD' };

  assert.deepEqual(detectInstalledHarnesses(home, env), ['claude', 'cursor', 'devin']);
  assert.deepEqual(inspectHarnessStatuses({ homeDir: home, env, svegaRoot: home })
    .filter(({ detected }) => detected).map(({ harness }) => harness), ['claude', 'cursor', 'devin']);
});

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

test('Windows skill installs create absolute junctions and uninstall only their own links', async (t) => {
  const home = await fixture(t);
  const skills = ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve'];
  const bundle = join(home, 'bundle');
  for (const name of skills) await mkdir(join(bundle, 'skills', name), { recursive: true });
  const userSkill = join(home, '.cursor', 'skills', 'svega-help');
  await mkdir(userSkill, { recursive: true });
  await writeFile(join(userSkill, 'SKILL.md'), '# User skill');
  let links = 0;
  const options = {
    homeDir: home, env: {}, svegaRoot: bundle, harnesses: ['cursor'] as const,
    createSkillLink: async (...args: Parameters<typeof symlink>) => {
      const [source, , type] = args;
      assert.equal(type, 'junction');
      assert.ok(skills.some((name) => source === join(bundle, 'skills', name)));
      links++;
      await symlink(...args);
    },
  };
  const platform = process.platform;
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const [installed] = await installHarnesses(options);
  assert.equal(links, skills.length * 2 - 1);
  assert.equal(installed?.skillsInstalled, skills.length - 1);
  assert.equal(installed?.hookInstalled, true);
  const source = await realpath(join(bundle, 'skills', 'svega'));
  const shared = join(home, '.agents', 'skills', 'svega');
  assert.equal(await realpath(shared), source);
  const [removed] = await uninstallHarnesses(options);
  assert.equal(removed?.skillsInstalled, 0);
  assert.equal(removed?.hookInstalled, false);
  assert.equal(await readFile(join(userSkill, 'SKILL.md'), 'utf8'), '# User skill');
  await assert.rejects(readlink(shared), { code: 'ENOENT' });
  assert.equal(await realpath(join(bundle, 'skills', 'svega')), source);
});

test('Windows managed copies survive reinstallation and keep shared skills until the last uninstall', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  const skills = ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve'];
  for (const name of skills) {
    const directory = join(bundle, 'skills', name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'SKILL.md'), '# Bundled skill');
  }
  const userSkill = join(home, '.cursor', 'skills', 'svega-help');
  await mkdir(userSkill, { recursive: true });
  await writeFile(join(userSkill, 'SKILL.md'), '# User skill');
  const options = {
    homeDir: home, env: {}, svegaRoot: bundle, harnesses: ['cursor', 'codex'] as const,
    createSkillLink: async () => { throw Object.assign(new Error('Junction denied'), { code: 'EPERM' }); },
  };
  const platform = process.platform;
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });

  await installHarnesses(options);
  const shared = join(home, '.agents', 'skills', 'svega', 'SKILL.md');
  await writeFile(shared, '# Local edit');
  await installHarnesses(options);
  assert.deepEqual(inspectHarnessStatuses(options).filter(({ hookInstalled }) => hookInstalled)
    .map(({ harness, skillsInstalled }) => [harness, skillsInstalled]), [['codex', 6], ['cursor', 5], ['t3', 0]]);
  assert.equal(await readFile(shared, 'utf8'), '# Local edit');
  await uninstallHarnesses({ ...options, harnesses: ['cursor'] });
  assert.equal(await readFile(shared, 'utf8'), '# Local edit');
  await uninstallHarnesses({ ...options, harnesses: ['codex'] });
  assert.equal(inspectHarnessStatuses(options).some(({ skillsInstalled }) => skillsInstalled > 0), false);
  await assert.rejects(readFile(shared), { code: 'ENOENT' });
  assert.equal(await readFile(join(userSkill, 'SKILL.md'), 'utf8'), '# User skill');
  assert.equal(await readFile(join(bundle, 'skills', 'svega', 'SKILL.md'), 'utf8'), '# Bundled skill');
});

test('a Windows skill copy failure rolls back the new skills before writing hooks', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  const skills = join(home, '.cursor', 'skills');
  const existing = join(skills, 'svega-evolve');
  await mkdir(join(bundle, 'skills', 'svega'), { recursive: true });
  await mkdir(existing, { recursive: true });
  await writeFile(join(existing, 'SKILL.md'), '# Keep');
  const options = {
    homeDir: home, env: {}, svegaRoot: bundle, harnesses: ['cursor'] as const,
    createSkillLink: async () => { throw Object.assign(new Error('Junction denied'), { code: 'EPERM' }); },
  };
  const platform = process.platform;
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });

  await assert.rejects(installHarnesses(options), { code: 'ENOENT' });
  const status = inspectHarnessStatuses(options).find(({ harness }) => harness === 'cursor');
  assert.equal(status?.hookInstalled, false);
  assert.equal(status?.skillsInstalled, 0);
  assert.equal(await readFile(join(existing, 'SKILL.md'), 'utf8'), '# Keep');
});

test('the installed Windsurf hook checks Cascade command and edit events', () => {
  const shell = evaluateHookEvent({
    harness: 'claude',
    rawJson: JSON.stringify({
      hook_event_name: 'pre_run_command', tool_info: { command_line: 'git push --force' },
    }),
  });
  assert.equal(shell.exitCode, 2);
  assert.deepEqual(parseHookPayload('claude', JSON.stringify({
    hook_event_name: 'pre_write_code', tool_info: { file_path: 'settings.json' }, cwd: '/checkout',
  })), { kind: 'write', filePath: 'settings.json', cwd: '/checkout' });
});

test('detects optional orchestrator executables without running them', async (t) => {
  const dir = await fixture(t);
  const windows = process.platform === 'win32';
  const extension = windows ? '.EXE' : '';
  for (const command of ['git', 'orca']) {
    await writeFile(join(dir, command + extension), '', { mode: 0o700 });
  }
  if (windows) await mkdir(join(dir, 't3.EXE'));
  else await writeFile(join(dir, 't3'), '', { mode: 0o600 });
  const statuses = await detectOrchestrators({ env: { PATH: dir }, platform: windows ? 'win32' : 'linux' });
  assert.deepEqual(statuses.map(({ kind }) => kind), ALL_ORCHESTRATORS);
  assert.deepEqual(statuses.filter((status) => status.available).map(({ kind, path }) => [kind, path]), [
    ['git-worktree', join(dir, 'git' + extension)], ['orca', join(dir, 'orca' + extension)],
  ]);
  assert.match(formatOrchestratorStatusText(statuses), /superset.*unavailable/i);
  for (const kind of ALL_ORCHESTRATORS) {
    const integration = renderOrchestratorIntegration(kind, '/opt/svega bin');
    assert.ok(integration.includes(kind));
    assert.ok(integration.includes("'/opt/svega bin'"));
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

test('generates every schedule target and validates modes and calendar inputs', () => {
  const targets = ['github-actions', 'launchd', 'cron', 'systemd', 'docker'] as const;
  const canonicalModes = ['full-check', 'fix-suggestions', 'suggest-by-impact', 'suggest-tickets'] as const;
  const legacyModes = ['nightly-audit', 'nightly-fix', 'impact-scout', 'ticket-harvester'] as const;
  assert.equal(isScheduleTarget('kubernetes'), false);
  assert.equal(isScheduleMode('audit'), false);
  const options = { repoRoot: '/data/Space & Co', slug: 'Space & Co', hour: 3, minute: 15 };
  for (const target of targets) {
    assert.equal(isScheduleTarget(target), true);
    for (const mode of canonicalModes) {
      assert.equal(isScheduleMode(mode), true);
      const artifact = generateScheduleArtifact({ ...options, target, mode });
      assert.ok(artifact.filename.includes(mode));
      const content = artifact.files.map((file) => file.content).join('\n');
      assert.match(content, /SVEGA_CACHE_DIR/);
    }
    for (const mode of legacyModes) {
      assert.equal(isScheduleMode(mode), true);
      const artifact = generateScheduleArtifact({ ...options, target, mode });
      assert.ok(canonicalModes.includes(artifact.mode));
    }
  }
  const render = (target: typeof targets[number]) => generateScheduleArtifact({ ...options, target, mode: 'full-check' });
  assert.match(render('github-actions').content,
    /cron: "15 3 \* \* \*"[\s\S]*fetch-depth: 0[\s\S]*npm install --global @sendatz\/vega[\s\S]*svega check --full/);
  assert.match(generateScheduleArtifact({
    ...options, target: 'github-actions', mode: 'impact-scout', cacheRoot: '/runner/cache dir',
  }).content, /SVEGA_CACHE_DIR='\/runner\/cache dir'[\s\S]*svega suggest-tasks --source impact/);
  assert.match(render('launchd').content, /com\.sendatz\.vega\.space-co\.full-check/);
  assert.match(render('launchd').content, /caffeinate<\/string>\s*<string>-i<\/string>\s*<string>svega<\/string>\s*<string>check<\/string>\s*<string>--full<\/string>/);
  assert.match(render('launchd').content, /Space &amp; Co/);
  assert.match(render('cron').content, /15 3 \* \* \* .* '([^']*\/)?Space & Co'.*svega check --full/);
  const systemd = render('systemd');
  assert.match(systemd.content, /OnCalendar=\*-\*-\* 03:15:00/);
  assert.ok(systemd.files.some(({ filename, content }) => filename.endsWith('.service') && content.includes('ExecStart=svega check --full')));
  assert.match(render('docker').content, /node:22-alpine[\s\S]*@sendatz\/vega[\s\S]*crond/);
  assert.throws(() => generateScheduleArtifact({ ...options, target: 'cron', mode: 'full-check', hour: 24 }), /hour/i);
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

test('installing T3 alone registers the detected provider hook and tracks its ownership', async (t) => {
  const home = await fixture(t);
  const codex = join(home, '.codex');
  await mkdir(codex);
  const options = { homeDir: home, env: { PATH: '' }, svegaRoot: join(home, 'bundle') };
  const t3 = { ...options, harnesses: ['t3'] as const };
  const provider = { ...options, harnesses: ['codex'] as const };
  const hook = join(codex, 'hooks.json');
  const [status] = await installHarnesses(t3);
  assert.equal(status?.hookMode, 'provider');
  assert.equal(status.hookInstalled, true);
  assert.match(await readFile(hook, 'utf8'), /svega hook codex/);

  await installHarnesses(provider);
  await uninstallHarnesses(t3);
  assert.match(await readFile(hook, 'utf8'), /svega hook codex/);
  await uninstallHarnesses(provider);
  await assert.rejects(readFile(hook), { code: 'ENOENT' });
});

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
  assert.equal(afterClaude.hooks.PreToolUse[1].hooks[0].command, `${bundledBin} hook claude`);
  assert.ok((await readFile(openCodeHook, 'utf8')).includes(`spawnSync(${JSON.stringify(bundledBin)}`));

  await installHarnesses({ ...options, svegaBin: '/opt/alt tools/svega' });
  await installHarnesses(options);
  const afterFlip = JSON.parse(await readFile(claudeSettings, 'utf8'));
  assert.equal(afterFlip.hooks.PreToolUse.length, 2);
  assert.equal(afterFlip.hooks.PreToolUse[1].hooks[0].command, `${bundledBin} hook claude`);
  assert.equal(inspectHarnessStatuses(options).find(({ harness }) => harness === 'claude')?.hookInstalled, true);

  await uninstallHarnesses(options);
  const restored = JSON.parse(await readFile(claudeSettings, 'utf8'));
  assert.deepEqual(restored.hooks.PreToolUse, [userHook]);
  await assert.rejects(readFile(openCodeHook), { code: 'ENOENT' });
});

test('resolves orchestrator-native execution when an orchestrator is available and harness-native without one', () => {
  const orcaEnv = { ORCA_STRUCTURED_SESSION: '1' };
  const orcaActive = resolveExecutionRoute({
    orchestrators: [
      { kind: 'git-worktree', available: true, path: '/usr/bin/git' },
      { kind: 'orca', available: true, path: '/usr/local/bin/orca' },
      { kind: 'conductor', available: true, path: '/usr/local/bin/conductor' },
    ],
    companions: [{ name: 'orchestration', installed: true, path: '/home/dev/.agents/skills/orchestration/SKILL.md' }],
    env: orcaEnv,
  });
  const expectedOrca = {
    recommendedMode: 'orchestrator-native',
    orchestrator: 'orca',
    activeSession: true,
    worktreeOwnership: 'external',
    shellCliDispatch: 'headless-only',
    companionSkill: { name: 'orchestration', path: '/home/dev/.agents/skills/orchestration/SKILL.md' },
  } as const;
  assert.deepEqual(orcaActive, {
    ...expectedOrca,
    spawn: executionSpawn(expectedOrca, resolveCacheRoot(orcaEnv)),
  });

  const otherOrchestrator = resolveExecutionRoute({
    orchestrators: [
      { kind: 'git-worktree', available: true, path: '/usr/bin/git' },
      { kind: 'orca', available: false },
      { kind: 'conductor', available: true, path: '/usr/local/bin/conductor' },
    ],
    env: {},
  });
  const expectedOther = {
    recommendedMode: 'orchestrator-native',
    orchestrator: 'conductor',
    activeSession: false,
    worktreeOwnership: 'external',
    shellCliDispatch: 'headless-only',
  } as const;
  assert.deepEqual(otherOrchestrator, {
    ...expectedOther,
    spawn: executionSpawn(expectedOther, resolveCacheRoot({})),
  });

  const gitOnly = resolveExecutionRoute({
    orchestrators: [
      { kind: 'git-worktree', available: true, path: '/usr/bin/git' },
      { kind: 'orca', available: false },
    ],
    env: {},
  });
  const expectedGit = {
    recommendedMode: 'harness-native',
    orchestrator: 'git-worktree',
    activeSession: false,
    worktreeOwnership: 'vega',
    shellCliDispatch: 'cross-agent-fallback',
  } as const;
  assert.deepEqual(gitOnly, {
    ...expectedGit,
    spawn: executionSpawn(expectedGit, resolveCacheRoot({})),
  });
});

test('executionSpawn produces the three exact route instructions', () => {
  assert.equal(
    executionSpawn({
      recommendedMode: 'orchestrator-native',
      orchestrator: 'orca',
      activeSession: true,
      worktreeOwnership: 'external',
      shellCliDispatch: 'headless-only',
      companionSkill: { name: 'orchestration', path: '/skills/orchestration/SKILL.md' },
    }, '/cache/svega'),
    "Read /skills/orchestration/SKILL.md. Start one worker per item with the orchestrator's worker command. The orchestrator creates and owns each worktree. Do not start an agent CLI from a shell in this session.",
  );
  assert.equal(
    executionSpawn({
      recommendedMode: 'orchestrator-native',
      orchestrator: 'conductor',
      activeSession: false,
      worktreeOwnership: 'external',
      shellCliDispatch: 'headless-only',
    }, '/cache/svega'),
    'Start one worker per item through conductor. It creates and owns each worktree. Do not start an agent CLI from a shell in this session.',
  );
  assert.equal(
    executionSpawn({
      recommendedMode: 'harness-native',
      orchestrator: 'git-worktree',
      activeSession: false,
      worktreeOwnership: 'vega',
      shellCliDispatch: 'cross-agent-fallback',
    }, '/cache/svega'),
    'Create one worktree per item: git worktree add -b <branch> "/cache/svega/worktrees/items/<id>" <base>. Start one subagent per item with this host\'s subagent tool and that path as its working directory. Without a subagent tool, build in that worktree yourself and report the item as unverified.',
  );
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

test('renderSessionStart, parseSessionStartCwd, renderHookVerdict, and scopePolicyForHook follow every harness contract', () => {
  const line = 'Vega: no Policy Pack applies here. The gate covers only built-in checks. Type /svega to set one up.';
  assert.equal(renderSessionStart('claude', undefined), undefined);
  assert.equal(renderSessionStart('codex', undefined), undefined);
  assert.equal(renderSessionStart('devin', undefined), undefined);
  assert.equal(renderSessionStart('gemini', undefined), '{}');
  assert.deepEqual(JSON.parse(renderSessionStart('claude', line) ?? ''), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: line },
  });
  assert.deepEqual(JSON.parse(renderSessionStart('codex', line) ?? ''), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: line },
  });
  assert.deepEqual(JSON.parse(renderSessionStart('devin', line) ?? ''), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: line },
  });
  assert.deepEqual(JSON.parse(renderSessionStart('gemini', line) ?? ''), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: line },
    systemMessage: line,
  });

  assert.equal(parseSessionStartCwd('{"cwd":"/work/repo"}'), '/work/repo');
  assert.equal(parseSessionStartCwd('not-json'), undefined);
  assert.equal(parseSessionStartCwd(''), undefined);

  const blockVerdict = {
    action: 'block' as const,
    reason: 'PR #41 has no independent passing verdict.',
    suggestedCommand: 'svega work land w3',
    ruleId: 'landing/required',
    origin: { packId: 'org', scope: 'org' as const },
    locked: true,
  };
  assert.equal(renderHookVerdict('claude', blockVerdict).stdout, undefined);
  assert.match(renderHookVerdict('claude', blockVerdict).stderr ?? '', /landing\/required/);
  assert.equal(renderHookVerdict('devin', blockVerdict).stdout, undefined);
  assert.equal(renderHookVerdict('devin', blockVerdict).exitCode, 2);
  assert.match(renderHookVerdict('devin', blockVerdict).stderr ?? '', /landing\/required/);
  assert.equal(JSON.parse(renderHookVerdict('cursor', blockVerdict).stdout ?? '').permission, 'deny');
  assert.equal(JSON.parse(renderHookVerdict('gemini', blockVerdict).stdout ?? '').decision, 'deny');

  const unlockedPolicy = mergePolicyPacks([{
    manifest: { version: 1, id: 'p', name: 'P', scope: 'project', guard: { requirePassingReview: { enabled: true } } },
    source: 'p',
  }]);
  const lockedPolicy = mergePolicyPacks([{
    manifest: { version: 1, id: 'o', name: 'O', scope: 'org', guard: { requirePassingReview: { enabled: true, enforce: 'locked' } } },
    source: 'o',
  }]);
  const unmanagedScope = { ...createDefaultProjectScopeConfig(), managedOrganizations: ['acme'], managedDirectories: ['/managed'] };
  assert.equal(scopePolicyForHook('/unmanaged/repo', '/unmanaged/repo', unlockedPolicy, unmanagedScope)?.landing, undefined);
  assert.equal(scopePolicyForHook('/unmanaged/repo', '/unmanaged/repo', lockedPolicy, unmanagedScope)?.landing?.enabled, true);
});

test('copy-mode skills detect legacy and stale version markers, refresh on install, and prune retired Vega skills safely', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  const skills = ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve'];
  for (const name of skills) {
    const dir = join(bundle, 'skills', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `# ${name} v0.2.0\n`);
  }

  const cursorSkills = join(home, '.cursor', 'skills');
  await mkdir(cursorSkills, { recursive: true });

  const legacySkill = join(cursorSkills, 'svega');
  await mkdir(legacySkill, { recursive: true });
  await writeFile(join(legacySkill, 'SKILL.md'), '# legacy 0.1.0\n');
  await writeFile(
    join(legacySkill, '.svega-managed-skill'),
    JSON.stringify([legacySkill, join(bundle, 'skills', 'svega')]) + '\n',
  );

  const staleSkill = join(cursorSkills, 'svega-verify');
  await mkdir(staleSkill, { recursive: true });
  await writeFile(join(staleSkill, 'SKILL.md'), '# stale 0.1.0\n');
  await writeFile(
    join(staleSkill, '.svega-managed-skill'),
    JSON.stringify({ path: staleSkill, source: join(bundle, 'skills', 'svega-verify'), version: '0.1.0' }) + '\n',
  );

  const retiredVegaLink = join(cursorSkills, 'old-vega-skill');
  await symlink(join(bundle, 'skills', 'old-vega-skill'), retiredVegaLink, process.platform === 'win32' ? 'junction' : 'dir');

  const retiredUserDir = join(cursorSkills, 'user-owned-retired');
  await mkdir(retiredUserDir, { recursive: true });
  await writeFile(join(retiredUserDir, 'SKILL.md'), '# User custom skill\n');

  const baseOptions = {
    homeDir: home,
    env: {},
    svegaRoot: bundle,
    harnesses: ['cursor'] as const,
    currentVersion: '0.2.0',
    retiredSkills: ['old-vega-skill', 'user-owned-retired'] as const,
    createSkillLink: async () => { throw Object.assign(new Error('Junction denied'), { code: 'EPERM' }); },
  };

  const before = inspectHarnessStatuses(baseOptions).find(({ harness }) => harness === 'cursor');
  assert.ok(before !== undefined);
  assert.deepEqual(before.staleSkills, ['svega', 'svega-verify']);
  assert.deepEqual(before.retiredSkills, ['old-vega-skill']);

  const platform = process.platform;
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });

  const [after] = await installHarnesses(baseOptions);
  assert.ok(after !== undefined);
  assert.equal(after.staleSkills, undefined);
  assert.equal(after.retiredSkills, undefined);
  assert.equal(after.skillsInstalled, skills.length);
  assert.equal(await readFile(join(legacySkill, 'SKILL.md'), 'utf8'), '# svega v0.2.0\n');
  assert.equal(await readFile(join(staleSkill, 'SKILL.md'), 'utf8'), '# svega-verify v0.2.0\n');
  const marker = JSON.parse(await readFile(join(legacySkill, '.svega-managed-skill'), 'utf8'));
  assert.equal(marker.version, '0.2.0');
  await assert.rejects(readlink(retiredVegaLink), { code: 'ENOENT' });
  assert.equal(await readFile(join(retiredUserDir, 'SKILL.md'), 'utf8'), '# User custom skill\n');
});

test('computeSkillTreeHash hashes nested files deterministically, excludes root markers, and rejects internal symlinks', async (t) => {
  const dir = await fixture(t);
  await mkdir(join(dir, 'references'), { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), '# Skill\n');
  await writeFile(join(dir, 'references', 'model-checks.md'), '# Checks v1\n');

  const h1 = computeSkillTreeHash(dir);
  await writeFile(join(dir, '.svega-managed-skill'), '{"version":"0.3.0"}\n');
  await writeFile(join(dir, '.svega-managed.json'), '{"version":"0.3.0"}\n');
  const h2 = computeSkillTreeHash(dir);
  assert.equal(h1, h2);

  await writeFile(join(dir, 'references', 'model-checks.md'), '# Checks v2\n');
  const h3 = computeSkillTreeHash(dir);
  assert.notEqual(h1, h3);

  await symlink(join(dir, 'SKILL.md'), join(dir, 'references', 'escape.md'));
  assert.throws(() => computeSkillTreeHash(dir), /Unexpected symlink in skill tree/);
});

test('same-semver nested file change triggers automatic copy-mode skill refresh while preserving user-edited copies', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  const skills = ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve'];
  for (const name of skills) {
    const dir = join(bundle, 'skills', name);
    await mkdir(join(dir, 'references'), { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `# ${name} v0.3.0\n`);
    await writeFile(join(dir, 'references', 'model-checks.md'), `# ${name} checks v1\n`);
  }

  const baseOptions = {
    homeDir: home,
    env: {},
    svegaRoot: bundle,
    harnesses: ['cursor'] as const,
    currentVersion: '0.3.0',
    createSkillLink: async () => { throw Object.assign(new Error('Junction denied'), { code: 'EPERM' }); },
  };

  const platform = process.platform;
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });

  await installHarnesses(baseOptions);
  const initialStatus = inspectHarnessStatuses(baseOptions).find(({ harness }) => harness === 'cursor');
  assert.equal(initialStatus?.staleSkills, undefined);
  assert.equal(initialStatus?.modifiedSkills, undefined);

  // Modify nested reference in bundled skill under the SAME semver (0.3.0 -> 0.3.0)
  await writeFile(join(bundle, 'skills', 'svega', 'references', 'model-checks.md'), '# svega checks v2\n');
  // User edits a different managed copy locally
  const editedPath = join(home, '.cursor', 'skills', 'svega-verify', 'SKILL.md');
  await writeFile(editedPath, '# User local override\n');

  const drifted = inspectHarnessStatuses(baseOptions).find(({ harness }) => harness === 'cursor');
  assert.deepEqual(drifted?.staleSkills, ['svega']);
  assert.deepEqual(drifted?.modifiedSkills, ['svega-verify']);

  const [repaired] = await installHarnesses(baseOptions);
  assert.equal(repaired?.staleSkills, undefined);
  assert.deepEqual(repaired?.modifiedSkills, ['svega-verify']);
  assert.equal(
    await readFile(join(home, '.cursor', 'skills', 'svega', 'references', 'model-checks.md'), 'utf8'),
    '# svega checks v2\n',
  );
  assert.equal(await readFile(editedPath, 'utf8'), '# User local override\n');
});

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

  // Remove one bundled skill (5 of 6 installed)
  await rm(join(home, '.claude', 'skills', 'svega-evolve'), { force: true });
  const partial = inspectHarnessStatuses(options).find(({ harness }) => harness === 'claude');
  assert.equal(partial?.skillsInstalled, 5);
  assert.deepEqual(partial?.missingSkills, ['svega-evolve']);

  // Repair partial install
  const [repaired] = await installHarnesses(options);
  assert.equal(repaired?.skillsInstalled, 6);
  assert.equal(repaired?.missingSkills, undefined);

  // Replace one symlink with a broken symlink pointing to a nonexistent directory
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
  // Write Claude settings with PreToolUse + third-party hook, but wrong command in SessionStart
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
  // Drifted Vega OpenCode plugin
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

  // Repair both harnesses while preserving third-party hooks and user settings
  const after = await installHarnesses(options);
  const claudeAfter = after.find(({ harness }) => harness === 'claude');
  const openCodeAfter = after.find(({ harness }) => harness === 'opencode');
  assert.equal(claudeAfter?.hookInstalled, true);
  assert.equal(claudeAfter?.sessionStartInstalled, true);
  assert.equal(openCodeAfter?.hookInstalled, true);

  const repairedClaude = JSON.parse(await readFile(claudeSettingsPath, 'utf8'));
  assert.equal(repairedClaude.theme, 'dark');
  assert.deepEqual(repairedClaude.hooks.PreToolUse[0], userThirdPartyHook);

  // Non-Vega user OpenCode plugin must be reported as a conflict and NEVER overwritten
  const userPlugin = 'export const MyCustomPlugin = async () => ({});\n';
  await writeFile(openCodePluginPath, userPlugin);
  const conflictStatus = inspectHarnessStatuses(options).find(({ harness }) => harness === 'opencode');
  assert.equal(conflictStatus?.hookInstalled, false);
  assert.ok((conflictStatus?.hookConflicts?.length ?? 0) > 0);

  await installHarnesses({ ...options, harnesses: ['opencode'] });
  assert.equal(await readFile(openCodePluginPath, 'utf8'), userPlugin);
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
