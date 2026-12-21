import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from './cli-main.js';
import { fixture, invoke, snapshotTree } from './cli-ext.test.fixture.js';

test('hook session-start emits a read-only upgrade nudge on stale installs and stays silent when up to date or disabled', async (t) => {
  const { cwd, home, root } = fixture(t);
  const cacheDir = join(root, 'isolated-cache');
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, SVEGA_CACHE_DIR: cacheDir };

  const packDir = join(root, 'boot-pack');
  mkdirSync(packDir);
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'boot-pack',
    name: 'Boot Pack',
    scope: 'project',
    filePatternChecks: [{ id: 'no-fixme', pattern: 'FIXME_NOW', reason: 'Fix before merge' }],
  }));
  assert.equal((await invoke('pack', 'add', packDir, '--cwd', cwd, '--home', home)).code, 0);

  mkdirSync(join(home, '.claude'));
  assert.equal((await invoke('init', '--cwd', cwd, '--home', home)).code, 0);

  const configPath = join(home, '.config', 'svega', 'config.json');
  const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(configPath, JSON.stringify({ ...cfg, lastInitVersion: '0.1.0' }, null, 2) + '\n');

  async function runSessionStart(harness: string, extraEnv: NodeJS.ProcessEnv = env) {
    let stdout = '';
    let stderr = '';
    const code = await runCli(['hook', 'session-start', harness, '--cwd', cwd, '--home', home], {
      cwd,
      env: extraEnv,
      stdin: (async function* () { yield '{}'; })(),
      stdout: (data) => { stdout += data; },
      stderr: (data) => { stderr += data; },
    });
    return { code, stdout, stderr };
  }

  const beforeTree = snapshotTree(home);
  const staleNudge = await runSessionStart('claude');
  assert.equal(staleNudge.code, 0);
  assert.equal(staleNudge.stderr, '');
  const parsed = JSON.parse(staleNudge.stdout);
  assert.match(parsed.hookSpecificOutput.additionalContext, /Vega upgraded to .*Run svega upgrade/);
  assert.deepEqual(snapshotTree(home), beforeTree);
  assert.equal(existsSync(cacheDir), false);

  const mutedReminder = await runSessionStart('claude', { ...env, SVEGA_SESSION_REMINDER: 'off' });
  assert.equal(mutedReminder.code, 0);
  assert.equal(mutedReminder.stdout, '');
  assert.equal(mutedReminder.stderr, '');

  const mutedNudge = await runSessionStart('claude', { ...env, SVEGA_SESSION_NUDGE: 'off' });
  assert.equal(mutedNudge.code, 0);
  assert.equal(mutedNudge.stdout, '');
  assert.equal(mutedNudge.stderr, '');

  assert.equal((await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home)).code, 0);
  const afterUpgrade = await runSessionStart('claude');
  assert.equal(afterUpgrade.code, 0);
  assert.equal(afterUpgrade.stdout, '');
  assert.equal(afterUpgrade.stderr, '');
});
