import assert from 'node:assert/strict';

import { createHash } from 'node:crypto';

import { spawnSync } from 'node:child_process';

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { fileURLToPath, pathToFileURL } from 'node:url';

import { test } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

test('matches actual CJS and MJS node test frames from compiled fixtures', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'spec-location-run-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const rootDigest = digest(root);
  for (const extension of ['cjs', 'mjs']) {
    const location = extension === 'mjs' ? 'nested/A b/開発/same.mjs' : 'nested/A b/開発/fixture.cjs';
    const file = join(root, ...location.split('/'));
    await mkdir(join(file, '..'), { recursive: true });
    const moduleSpecifier = extension === 'mjs'
      ? `import { matchesSpecLocation } from ${JSON.stringify(new URL('./spec-location.js', import.meta.url).href)}; import assert from 'node:assert/strict';`
      : '';
    const requireLine = extension === 'cjs'
      ? `const { matchesSpecLocation } = require(${JSON.stringify(fileURLToPath(new URL('./spec-location.js', import.meta.url)))}); const assert = require('node:assert/strict');`
      : '';
    const source = `${moduleSpecifier}${requireLine}\nconst { test } = ${extension === 'mjs' ? "await import('node:test')" : "require('node:test')"};\ntest('location', (context) => { assert.equal(context.filePath, ${JSON.stringify(file)}); assert.equal(matchesSpecLocation('${location}', context.filePath, '${rootDigest}'), true); });\n`;
    await writeFile(file, source);
    const options = { cwd: root, encoding: 'utf8' as const, env: { ...process.env, NODE_TEST_CONTEXT: undefined } };
    const launch = spawnSync(process.execPath, ['--test', '--test-reporter=spec', file], options);
    assert.equal(launch.status, 0, launch.stderr);
    assert.match(launch.stdout + launch.stderr, /✔ location/);
    const negativeHeader = extension === 'mjs' ? 'same.mjs' : 'fixture.cjs';
    const negative = source.replace(`'${location}'`, `'${negativeHeader}'`);
    await writeFile(file, negative);
    const rejected = spawnSync(process.execPath, ['--test', '--test-reporter=spec', file], options);
    assert.notEqual(rejected.status, 0, rejected.stdout);
    const coordinate = extension === 'mjs' ? pathToFileURL(file).href : file;
    assert.ok((rejected.stdout + rejected.stderr).includes(coordinate), rejected.stdout + rejected.stderr);
  }
});
