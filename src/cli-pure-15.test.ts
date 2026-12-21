import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { runCli } from './cli-main.js';
import { fixture, invoke } from './cli-ext.test.fixture.js';

test('hook session-start reminds only in built-in-only repos, respects SVEGA_SESSION_REMINDER and SVEGA_SESSION_NUDGE, never writes, and init --dry-run plans SessionStart', async (t) => {
  const { cwd, home, root } = fixture(t);
  const cacheDir = join(root, 'isolated-cache');
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, SVEGA_CACHE_DIR: cacheDir };

  async function runSessionStart(harness: string, targetCwd: string, payload = '{}', extraEnv: NodeJS.ProcessEnv = env) {
    let stdout = '';
    let stderr = '';
    const code = await runCli(['hook', 'session-start', harness, '--cwd', targetCwd, '--home', home], {
      cwd: targetCwd,
      env: extraEnv,
      stdin: (async function* () { yield payload; })(),
      stdout: (data) => { stdout += data; },
      stderr: (data) => { stderr += data; },
    });
    return { code, stdout, stderr };
  }

  const bareClaude = await runSessionStart('claude', cwd);
  assert.equal(bareClaude.code, 0);
  assert.equal(bareClaude.stderr, '');
  const expectedLine = 'Vega uses built-in checks here. Run /svega set up to add project checks.';
  assert.deepEqual(JSON.parse(bareClaude.stdout), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: expectedLine },
  });

  const bareGemini = await runSessionStart('gemini', cwd);
  assert.equal(bareGemini.code, 0);
  assert.equal(bareGemini.stderr, '');
  assert.deepEqual(JSON.parse(bareGemini.stdout), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: expectedLine },
    systemMessage: expectedLine,
  });

  assert.equal(existsSync(cacheDir), false);
  assert.equal(existsSync(join(home, '.config')), false);

  const disabledViaReminder = await runSessionStart('claude', cwd, '{}', { ...env, SVEGA_SESSION_REMINDER: 'off' });
  assert.equal(disabledViaReminder.code, 0);
  assert.equal(disabledViaReminder.stdout, '');
  assert.equal(disabledViaReminder.stderr, '');

  const disabledViaNudge = await runSessionStart('claude', cwd, '{}', { ...env, SVEGA_SESSION_NUDGE: 'off' });
  assert.equal(disabledViaNudge.code, 0);
  assert.equal(disabledViaNudge.stdout, '');
  assert.equal(disabledViaNudge.stderr, '');

  const nonRepo = join(root, 'plain-dir');
  mkdirSync(nonRepo);
  const outsideClaude = await runSessionStart('claude', nonRepo);
  assert.equal(outsideClaude.code, 0);
  assert.equal(outsideClaude.stdout, '');
  assert.equal(outsideClaude.stderr, '');

  const outsideGemini = await runSessionStart('gemini', nonRepo);
  assert.equal(outsideGemini.code, 0);
  assert.equal(outsideGemini.stdout.trim(), '{}');
  assert.equal(outsideGemini.stderr, '');

  const packDir = join(root, 'boot-pack');
  mkdirSync(packDir);
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'boot-pack',
    name: 'Boot Pack',
    scope: 'project',
    match: { repos: [basename(cwd)] },
    filePatternChecks: [{ id: 'no-todo', pattern: 'FIXME_NOW', reason: 'Fix before merge' }],
  }));
  assert.equal((await invoke('pack', 'add', packDir, '--cwd', cwd, '--home', home)).code, 0);

  const configBefore = readdirSync(join(home, '.config', 'svega')).sort();
  const bootedClaude = await runSessionStart('claude', cwd);
  assert.equal(bootedClaude.code, 0);
  assert.equal(bootedClaude.stdout, '');
  assert.equal(bootedClaude.stderr, '');

  const bootedGemini = await runSessionStart('gemini', cwd);
  assert.equal(bootedGemini.code, 0);
  assert.equal(bootedGemini.stdout.trim(), '{}');
  assert.equal(bootedGemini.stderr, '');
  assert.deepEqual(readdirSync(join(home, '.config', 'svega')).sort(), configBefore);
  assert.equal(existsSync(cacheDir), false);

  writeFileSync(join(home, '.config', 'svega', 'packs.json'), '{corrupt');
  const corruptRes = await runSessionStart('claude', cwd);
  assert.equal(corruptRes.code, 0);
  assert.equal(corruptRes.stdout, '');
  assert.equal(corruptRes.stderr, '');

  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  mkdirSync(join(home, '.gemini'));
  const dryInit = await invoke('init', '--cwd', cwd, '--home', home, '--dry-run', '--json');
  assert.equal(dryInit.code, 0, dryInit.stderr);
  const dryData = JSON.parse(dryInit.stdout);
  assert.ok(dryData.hookEvents.claude.includes('SessionStart'));
  assert.ok(dryData.hookEvents.codex.includes('SessionStart'));
  assert.ok(dryData.hookEvents.gemini.includes('SessionStart'));
});
