import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { matchesSpecLocation } from './spec-location.js';

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

test('matches relative headers only below the exact digest-bound root', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'spec-location-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const nested = join(root, 'nested', 'A b');
  const sibling = join(root, 'sibling');
  await mkdir(nested, { recursive: true });
  await mkdir(sibling);
  const rootDigest = digest(root);
  const header = 'nested/A b/same.mjs';
  const frame = join(root, ...header.split('/'));

  assert.equal(matchesSpecLocation('same.mjs', join(root, 'same.mjs'), rootDigest), true);
  assert.equal(matchesSpecLocation(header, frame, rootDigest), true);
  assert.equal(matchesSpecLocation('same.mjs', frame, rootDigest), false);
  assert.equal(matchesSpecLocation('nested/A b/same.mjs', join(sibling, 'same.mjs'), rootDigest), false);
  assert.equal(matchesSpecLocation('nested/A b/same.mjs', join(root, 'nested', 'other', 'A b', 'same.mjs'), rootDigest), false);
  assert.equal(matchesSpecLocation('nested/A b/same.mjs', pathToFileURL(frame).href, rootDigest), true);
  assert.equal(matchesSpecLocation('nested/A b/same.mjs', pathToFileURL(frame).href, digest(join(root, 'nested'))), false);
});

test('supports literals and valid subdirectory depths while rejecting ambiguous paths', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'spec-location-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const rootDigest = digest(root);
  for (const header of ['same.mjs', 'one/same.mjs', 'one/two/three/same.mjs', 'A #/雪/same.mjs']) {
    const frame = join(root, ...header.split('/'));
    assert.equal(matchesSpecLocation(header, frame, rootDigest), true, header);
    assert.equal(matchesSpecLocation(header, pathToFileURL(frame).href, rootDigest), true, header);
  }
  for (const location of ['', '.', './same.mjs', 'one/../same.mjs', 'one//same.mjs', 'one/', '\0same.mjs']) {
    assert.equal(matchesSpecLocation(location, join(root, 'same.mjs'), rootDigest), false, location);
  }
  for (const invalidDigest of ['', 'A'.repeat(64), '0'.repeat(63), 'g'.repeat(64)]) {
    assert.equal(matchesSpecLocation('same.mjs', join(root, 'same.mjs'), invalidDigest), false, invalidDigest);
  }
  for (const invalidFrame of [
    'relative/same.mjs',
    pathToFileURL(join(root, 'same.mjs')).href + '?x=1',
    pathToFileURL(join(root, 'same.mjs')).href + '#x',
    'https://example.test/same.mjs',
    'file:///bad/%GG',
    'file:///bad/%2Fname',
    `file://${root}/A%23/same.mjs`,
  ]) assert.equal(matchesSpecLocation('same.mjs', invalidFrame, rootDigest), false, invalidFrame);
  for (const invalidFrame of [
    'file:///data/drop/../test.mjs',
    'file:///data/%2e/test.mjs',
    'file:///data/test.mjs#',
    'file:///data/test.mjs?',
    'file:data/test.mjs',
    'file:///data/test.mjs\n',
  ]) assert.equal(matchesSpecLocation('test.mjs', invalidFrame, digest('/data')), false, invalidFrame);
  const invalidValues: readonly unknown[] = [null, undefined, 0, {}, [], Symbol('path')];
  for (const value of invalidValues) {
    assert.equal(matchesSpecLocation(value as string, 'file:///data/test.mjs', digest('/data')), false);
    assert.equal(matchesSpecLocation('test.mjs', value as string, digest('/data')), false);
    assert.equal(matchesSpecLocation('test.mjs', 'file:///data/test.mjs', value as string), false);
  }
});

test('requires exact absolute headers and bounds deep paths', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'spec-location-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const absolute = join(root, 'nested', 'same.mjs');
  assert.equal(matchesSpecLocation(absolute, absolute, digest(root)), true);
  assert.equal(matchesSpecLocation(absolute, absolute, digest(absolute)), false);
  assert.equal(matchesSpecLocation(absolute, join(root, 'nested', 'prefix-same.mjs'), digest(root)), false);
  assert.equal(matchesSpecLocation(join(root, 'other', 'same.mjs'), absolute, digest(root)), false);
  const deep = Array.from({ length: 257 }, (_, index) => `d${index}`).join('/');
  assert.equal(matchesSpecLocation(`${deep}/same.mjs`, join(root, ...deep.split('/'), 'same.mjs'), digest(root)), false);
  assert.equal(matchesSpecLocation('same.mjs', 'file:///broken/%E0%A4%A', digest(root)), false);
});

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
