import assert from 'node:assert/strict';

import { mkdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { resolveCacheRoot } from '../core/cache.js';

import { inspectHarnessStatuses, installHarnesses } from './harness-installer.js';

import { executionSpawn, resolveExecutionRoute } from './orchestrators.js';

import { mergePolicyPacks } from '../core/policy-pack.js';

import { createDefaultProjectScopeConfig } from '../core/project-config.js';

import { parseSessionStartCwd, renderHookVerdict, renderSessionStart, scopePolicyForHook } from './hook-bridge.js';

import { fixture } from './adapters.test.fixture.js';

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
