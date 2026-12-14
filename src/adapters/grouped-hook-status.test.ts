import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { inspectHarnessStatuses } from './harness-installer.js';

test('inspectHarnessStatuses requires an array for grouped PreToolUse hooks', async (t) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const homeDir = await mkdtemp(join(cacheRoot, 'grouped hooks 検証-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  await ensureDir(join(homeDir, '.claude'));
  const settingsPath = join(homeDir, '.claude', 'settings.json');
  const matcher = 'Bash|Shell|Edit|Write|MultiEdit|NotebookEdit|apply_patch';
  const command = { type: 'command', command: '"custom tools/svega" hook claude' };
  const sessionStart = { type: 'command', command: 'svega hook session-start claude' };

  for (const { label, hooks, installed } of [
    { label: 'array', hooks: [command], installed: true },
    { label: 'command object', hooks: command, installed: false },
    { label: 'array-like object', hooks: { 0: command, length: 1 }, installed: false },
    { label: 'restored array', hooks: [command], installed: true },
  ]) {
    const settings = JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher, hooks }],
        SessionStart: [{ matcher: 'startup', hooks: [sessionStart] }],
      },
    });
    await writeFile(settingsPath, settings);
    const claude = inspectHarnessStatuses({ homeDir, env: {}, svegaRoot: homeDir })
      .find(({ harness }) => harness === 'claude');
    assert.equal(claude?.hookInstalled, installed, label);
    assert.equal(claude?.sessionStartInstalled, true, label);
    assert.equal(await readFile(settingsPath, 'utf8'), settings, label);
  }
});
