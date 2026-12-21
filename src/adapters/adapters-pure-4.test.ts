import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture } from './adapters.test.fixture.js';
import { ALL_HARNESSES, inspectHarnessStatuses, installHarnesses, SESSION_START_HARNESSES, uninstallHarnesses } from './harness-installer.js';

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
