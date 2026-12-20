import assert from 'node:assert/strict';

import { execFile } from 'node:child_process';

import { mkdir, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import test from 'node:test';

import { promisify } from 'node:util';

import { bundlePolicyPack, computeDirectorySha256, computeFileSha256, resolvePackSource } from './pack-sources.js';

import { disposableDir, manifest } from './policy-pack-guard.test.fixture.js';

test('bundles the manifest and keeps the published checksum paired across concurrent writers', async (t) => {
  const dir = await disposableDir(t);
  const first = join(dir, 'first');
  const second = join(dir, 'second');
  for (const path of [first, second]) {
    await mkdir(path);
    await writeFile(join(path, 'svega-pack.json'), JSON.stringify({ ...manifest, id: path === first ? 'first' : 'second' }));
  }
  const output = join(dir, 'release.tgz');
  await Promise.all([bundlePolicyPack(first, output), bundlePolicyPack(second, output)]);
  const checksum = (await readFile(output + '.sha256', 'utf8')).trim().split(/\s+/)[0];
  assert.equal(checksum, await computeFileSha256(output));
  const { stdout } = await promisify(execFile)('tar', ['-xOf', output, './svega-pack.json']);
  assert.match(stdout, /"id":"(?:first|second)"/);
});

test('restores a prior tarball when the sidecar cannot be published', async (t) => {
  const dir = await disposableDir(t);
  const local = join(dir, 'source');
  await mkdir(local);
  const source = join(local, 'svega-pack.json');
  await writeFile(source, JSON.stringify(manifest));
  const output = join(dir, 'release.tgz');
  const { sha256, checksumPath } = await bundlePolicyPack(local, output);
  await rm(checksumPath);
  await mkdir(checksumPath);
  await writeFile(source, JSON.stringify({ ...manifest, name: 'Second version' }));
  await assert.rejects(bundlePolicyPack(local, output));
  assert.equal(await computeFileSha256(output), sha256);
  await assert.rejects(open(output + '.lock'), { code: 'ENOENT' });
});

test('resolves a local archive with its exact tarball SHA-256 pin', async (t) => {
  const dir = await disposableDir(t);
  const local = join(dir, 'source');
  await mkdir(local);
  await writeFile(join(local, 'svega-pack.json'), JSON.stringify(manifest));
  const output = join(dir, 'release.tgz');
  const { sha256 } = await bundlePolicyPack(local, output);
  const options = { cachePacksDir: join(dir, 'cache') };
  const registration = { id: 'release', source: 'file:' + output, sha256, addedAt: '2026-12-04' };
  const actual = await resolvePackSource(registration, options);
  assert.deepEqual(actual.manifest, manifest);
  assert.equal(actual.sha256, sha256);
  await assert.rejects(resolvePackSource({ ...registration, sha256: '0'.repeat(64) }, options), /SHA-256 mismatch/i);
});

test('rejects links in a tarball before extracting a pack', async (t) => {
  const dir = await disposableDir(t);
  const local = join(dir, 'source');
  await mkdir(local);
  const target = join(dir, 'outside.json');
  await writeFile(target, JSON.stringify(manifest));
  await symlink(target, join(local, 'svega-pack.json'));
  const tgz = join(dir, 'linked.tgz');
  await promisify(execFile)('tar', ['-czf', tgz, '-C', local, '.']);
  await assert.rejects(resolvePackSource({
    id: 'release', source: 'file:' + tgz, sha256: await computeFileSha256(tgz), addedAt: '2026-12-04',
  }, { cachePacksDir: join(dir, 'cache') }), /unsupported archive entry/i);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), manifest);
});

test('custom resolvers receive literal URI and destination arguments', async (t) => {
  const dir = await disposableDir(t);
  const source = 'internal:release;literal $&';
  const registration = { id: 'release', source, addedAt: '2026-12-04' };
  const customResolvers = [{
    scheme: 'internal',
    command: [process.execPath, '-e',
      "const [uri, dest, raw] = process.argv.slice(1); const manifest = { ...JSON.parse(raw), description: uri };"
      + "require('node:fs').writeFileSync(require('node:path').join(dest, 'svega-pack.json'), JSON.stringify(manifest));",
      '${uri}', '${dest}', JSON.stringify(manifest)],
  }];
  const options = { cachePacksDir: join(dir, 'cache') };
  await assert.rejects(resolvePackSource(registration, options), /no custom resolver/i);
  const pack = await resolvePackSource(registration, { ...options, customResolvers });
  assert.deepEqual(pack.manifest, { ...manifest, description: source });
  assert.equal(pack.sha256, await computeDirectorySha256(pack.packDir));
  assert.equal(pack.cached, false);
});

test('resolves a git pack from the selected remote branch and subdirectory', async (t) => {
  const dir = await disposableDir(t);
  const remote = join(dir, 'git-fixture');
  const pack = join(remote, 'packs', 'release');
  const command = promisify(execFile);
  await mkdir(pack, { recursive: true });
  const git = (...args: string[]) => command('git', ['-C', remote, ...args]);
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.email', 'test@example.org');
  await git('config', 'user.name', 'Pack Test');
  await git('config', 'commit.gpgsign', 'false');
  await writeFile(join(pack, 'svega-pack.json'), JSON.stringify({ ...manifest, name: 'Main' }));
  await git('add', '.');
  await git('commit', '-qm', 'main');
  await git('checkout', '-qb', 'packed/release');
  await writeFile(join(pack, 'svega-pack.json'), JSON.stringify(manifest));
  await git('commit', '-qam', 'release');
  const sha256 = await computeDirectorySha256(pack);
  await git('checkout', '-q', 'main');

  const uri = 'ssh://git@example.org/team/rules.git';
  const result = await resolvePackSource({ id: 'release', source: 'git+' + uri + '#ref=packed%2Frelease&path=packs%2Frelease',
    sha256, addedAt: '2026-12-04' }, {
    cachePacksDir: join(dir, 'cache'),
    executor: (file, args, opts) => command(file, args.map((arg) => arg === uri ? remote : arg), { ...opts }),
  });
  assert.deepEqual(result.manifest, manifest);
  assert.equal(result.sha256, sha256);
});

test('resolves npm tarballs without enabling lifecycle scripts', async (t) => {
  const dir = await disposableDir(t);
  const packageDir = join(dir, 'package');
  await mkdir(packageDir);
  await writeFile(join(packageDir, 'svega-pack.json'), JSON.stringify(manifest));
  const tgz = join(dir, 'example.tgz');
  await promisify(execFile)('tar', ['-czf', tgz, '-C', dir, 'package']);
  const spec = '@example/release@1.0.0';
  const actual = await resolvePackSource({ id: 'release', source: 'npm:' + spec,
    sha256: await computeFileSha256(tgz), addedAt: '2026-12-04' }, {
    cachePacksDir: join(dir, 'cache'),
    executor: async (command, args, { cwd }) => {
      assert.equal(command, 'npm');
      assert.equal(args[0], 'pack');
      assert.ok(args.includes('--ignore-scripts'));
      assert.deepEqual(args.slice(-2), ['--', spec]);
      await writeFile(join(cwd, 'example-release-1.0.0.tgz'), await readFile(tgz));
    },
  });
  assert.deepEqual(actual.manifest, manifest);
});
