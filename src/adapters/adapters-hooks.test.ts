import assert from 'node:assert/strict';

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { Readable } from 'node:stream';

import { test } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import { ALL_HARNESSES, detectInstalledHarnesses, inspectHarnessStatuses } from './harness-installer.js';

import { ALL_ORCHESTRATORS, detectOrchestrators, formatOrchestratorStatusText, renderOrchestratorIntegration } from './orchestrators.js';

import { tryExecGitSyncInProcess } from '../core/git.js';

import { mergePolicyPacks } from '../core/policy-pack.js';

import { createDefaultProjectScopeConfig } from '../core/project-config.js';

import { evaluateHookEvent, parseHookPayload, runHookBridgeCli } from './hook-bridge.js';

import { fixture } from './adapters.test.fixture.js';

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
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main'], { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }), undefined);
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
