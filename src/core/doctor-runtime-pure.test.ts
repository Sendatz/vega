import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveCacheRoot } from './cache.js';
import { assertOutsideWorktree, runDoctor } from './doctor.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cacheRoot = resolveCacheRoot();

async function createFixtureRoot(prefix: string): Promise<string> {
  assert.ok(isAbsolute(cacheRoot), `Test cache root must be an absolute path, got "${cacheRoot}"; set HOME, XDG_CACHE_HOME or SVEGA_CACHE_DIR`);
  await assertOutsideWorktree(projectRoot, cacheRoot);
  await mkdir(cacheRoot, { recursive: true });
  return mkdtemp(join(cacheRoot, prefix));
}

test('doctor reports unavailable identity when the process entry is missing', async () => {
  const fixtureRoot = await createFixtureRoot('doctor-runtime-unavailable-');
  const home = join(fixtureRoot, 'home');
  const entry = process.argv[1];
  try {
    await mkdir(home, { recursive: true });
    delete process.argv[1];
    const report = await runDoctor({
      cwd: fixtureRoot,
      homeDir: home,
      env: {
        HOME: home,
        XDG_CONFIG_HOME: join(home, 'config'),
        SVEGA_CACHE_DIR: join(fixtureRoot, 'cache'),
      },
    });
    assert.deepEqual(report.runtime, { entryRealpath: null, status: 'unavailable', build: null });
  } finally {
    if (entry === undefined) delete process.argv[1];
    else process.argv[1] = entry;
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});
