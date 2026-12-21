import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-ext.test.fixture.js';

test('context --json exposes upgrade status and clears it after svega upgrade --apply', async (t) => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(home, '.claude'));
  const initRes = await invoke('init', '--cwd', cwd, '--home', home);
  assert.equal(initRes.code, 0, initRes.stderr);

  const configPath = join(home, '.config/svega/config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.lastInitVersion = '0.1.0';
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');

  const before = await invoke('context', '--cwd', cwd, '--home', home, '--json');
  assert.equal(before.code, 0, before.stderr);
  const beforeData = JSON.parse(before.stdout);
  assert.equal(beforeData.upgrade.upToDate, false);
  assert.equal(beforeData.upgrade.next, 'svega upgrade --apply');
  assert.ok(beforeData.upgrade.actions.length > 0);

  const applied = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home);
  assert.equal(applied.code, 0, applied.stderr);

  const after = await invoke('context', '--cwd', cwd, '--home', home, '--json');
  assert.equal(after.code, 0, after.stderr);
  const afterData = JSON.parse(after.stdout);
  assert.equal(afterData.upgrade.upToDate, true);
  assert.deepEqual(afterData.upgrade.actions, []);
});
