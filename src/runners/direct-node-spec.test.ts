import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import { directNodeSpec } from './direct-node-spec.js';

import { command, multiline, script } from './direct-node-spec.test.fixture.js';

test('runs both literal Node spec inputs in either argv order', async (context) => {
  if (process.platform === 'win32' || process.execPath.includes("'")) {
    assert.equal(directNodeSpec(command(), {}), undefined);
    return;
  }
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const cwd = await mkdtemp(join(cacheRoot, 'direct-node-spec-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, multiline), "require('node:test')('loaded multiline', () => {});");
  await writeFile(join(cwd, script), "require('node:test')('loaded script', () => {});");
  const env = { TMPDIR: cwd };
  for (const [first, second] of [[multiline, script], [script, multiline]] as const) {
    const launch = directNodeSpec(command(first, second), env);
    assert.ok(launch);
    assert.deepEqual(launch, { executable: process.execPath, args: ['--test', '--test-reporter=spec', first, second] });
    const stdout = execFileSync(launch.executable, launch.args, { cwd, env, encoding: 'utf8' });
    assert.match(stdout, /loaded multiline/);
    assert.match(stdout, /loaded script/);
  }
});
