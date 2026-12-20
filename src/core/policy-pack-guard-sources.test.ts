import assert from 'node:assert/strict';

import { mkdir, open, readFile, rename, symlink, writeFile } from 'node:fs/promises';

import { join, resolve } from 'node:path';

import test from 'node:test';

import { evaluateWritePath } from './guard-engine.js';

import { computeDirectorySha256, computeFileSha256, defaultPackRegistryPath, expandEnvHeaders, loadPackRegistry, parsePackSource, resolvePackSource, savePackRegistry } from './pack-sources.js';

import { mergePolicyPacks } from './policy-pack.js';

import { disposableDir, manifest } from './policy-pack-guard.test.fixture.js';

test('honors explicit protected path match modes', () => {
  const rule = { id: 'protected', reason: 'Controlled path', suggestedCommand: 'review' };
  const policy = mergePolicyPacks([{ manifest: { ...manifest, guard: { protectedPaths: [
    { ...rule, id: 'exact', pattern: './config/settings.json', matchMode: 'exact' },
    { ...rule, id: 'prefix', pattern: 'strict/config/', matchMode: 'prefix' },
    { ...rule, id: 'segment', pattern: 'secrets', matchMode: 'segment' },
    { ...rule, id: 'glob', pattern: 'data/[12]?.sql', matchMode: 'glob' },
    { ...rule, id: 'literal-glob', pattern: 'literal', matchMode: 'glob' },
  ] } }, source: 'file:release' }]);
  for (const path of ['.\\config\\settings.json', 'strict/config', 'strict/config/file', 'nested/secrets/value',
    'data/1a.sql', '/abs/repo/data/2b.sql', 'literal']) {
    assert.equal(evaluateWritePath(path, policy).action, 'block', path);
  }
  for (const path of ['config/settings.json/extra', '/abs/repo/config/settings.json', 'nested/strict/config/file',
    'nested/my-secrets/value', 'data/3a.sql', 'nested/data/1a.sql', 'literal/child']) {
    assert.equal(evaluateWritePath(path, policy).action, 'allow', path);
  }
});

test('roots protected write rules through real paths and existing ancestors', async (t) => {
  const directory = await disposableDir(t);
  const repo = join(directory, 'repo');
  const alias = join(directory, 'alias');
  await mkdir(repo);
  await symlink(repo, alias, 'junction');
  const rule = { reason: 'Controlled path', suggestedCommand: 'review' };
  const policy = mergePolicyPacks([{ manifest: { ...manifest, guard: { protectedPaths: [
    { ...rule, id: 'config', pattern: 'app.config.ts', matchMode: 'exact' },
    { ...rule, id: 'migrations', pattern: 'db/migrations', matchMode: 'prefix' },
    { ...rule, id: 'generated', pattern: 'generated/*.ts', matchMode: 'glob' },
    { ...rule, id: 'infra', pattern: 'infra/*.tf' },
  ] } }, source: 'file:release' }]);
  for (const path of ['app.config.ts', 'db/migrations/001.sql', 'generated/client.ts', 'infra/main.tf']) {
    assert.equal(evaluateWritePath(join(alias, path), policy, repo).action, 'block', path);
    assert.equal(evaluateWritePath(join(repo, path), policy, alias).action, 'block', path);
    assert.equal(evaluateWritePath(join(`${repo}-sibling`, path), policy, repo).action, 'allow', path);
    assert.equal(evaluateWritePath(join(repo, 'nested', path), policy, repo).action, 'allow', path);
  }
  assert.equal(evaluateWritePath('C:\\repo\\db\\migrations\\001.sql', policy, 'C:/repo').action, 'block');
  assert.equal(evaluateWritePath('D:\\repo\\app.config.ts', policy, 'C:/repo').action, 'allow');
});

test('parses all supported source kinds and decoded git selectors', () => {
  const base = resolve('test-base');
  assert.deepEqual(parsePackSource('./.svega/packs/release', base), { kind: 'in-repo', path: resolve(base, '.svega/packs/release') });
  assert.deepEqual(parsePackSource('file:./policy', base), { kind: 'file', path: resolve(base, 'policy') });
  assert.deepEqual(parsePackSource('file:///tmp/policy%20pack'), { kind: 'file', path: '/tmp/policy pack' });
  assert.deepEqual(parsePackSource('git+https://example.org/org/policy.git#ref=release%2Fv2&path=packs%2Frelease'), {
    kind: 'git', uri: 'https://example.org/org/policy.git', ref: 'release/v2', path: 'packs/release',
  });
  assert.deepEqual(parsePackSource('git+ssh://git@example.org/org/policy.git'), { kind: 'git', uri: 'ssh://git@example.org/org/policy.git' });
  assert.deepEqual(parsePackSource('npm:@example/release@2'), { kind: 'npm', spec: '@example/release@2' });
  for (const [kind, uri] of [['https', 'https://example.org/policy.tgz'], ['s3', 's3://bucket/name'], ['gs', 'gs://bucket/name']]) {
    assert.deepEqual(parsePackSource(uri ?? ''), { kind, uri });
  }
  assert.deepEqual(parsePackSource('internal:release'), { kind: 'custom', scheme: 'internal', uri: 'internal:release' });
  assert.throws(() => parsePackSource('git+https://example.org/release#path=../outside'), /path/i);
  assert.throws(() => parsePackSource('npm:../../outside'), /npm/i);
});

test('expands only whole env header references', () => {
  assert.deepEqual(expandEnvHeaders({
    Authorization: 'env:PACK_TOKEN', Literal: 'Bearer ${PACK_TOKEN}', Prefix: 'Bearer env:PACK_TOKEN', Empty: 'env:EMPTY',
  }, { PACK_TOKEN: 'Bearer example', EMPTY: '' }), {
    Authorization: 'Bearer example', Literal: 'Bearer ${PACK_TOKEN}', Prefix: 'Bearer env:PACK_TOKEN', Empty: '',
  });
  assert.throws(() => expandEnvHeaders({ Authorization: 'env:MISSING_TOKEN' }, {}), /MISSING_TOKEN/);
});

test('persists validated registrations and honors the XDG registry location', async (t) => {
  const dir = await disposableDir(t);
  const path = defaultPackRegistryPath(dir, { XDG_CONFIG_HOME: join(dir, 'config') });
  assert.equal(path, join(dir, 'config', 'svega', 'packs.json'));
  assert.equal(defaultPackRegistryPath(dir, { XDG_CONFIG_HOME: '' }), join(dir, '.config', 'svega', 'packs.json'));
  assert.deepEqual(await loadPackRegistry(path), []);
  const registration = {
    id: 'release', source: 'https://example.org/release.tgz', scope: 'org',
    sha256: 'a'.repeat(64), addedAt: '2026-12-04T00:00:00Z', headers: { Authorization: 'env:PACK_TOKEN' },
  } as const;
  await savePackRegistry([registration], path);
  assert.deepEqual(await loadPackRegistry(path), [registration]);
  await writeFile(path, '{"version":1,"packs":[{"id":"release","source":false}]}');
  await assert.rejects(loadPackRegistry(path), /invalid.*registration/i);
});

test('hashes directory contents and paths independently of creation order', async (t) => {
  const dir = await disposableDir(t);
  const left = join(dir, 'left');
  const right = join(dir, 'right');
  await mkdir(left);
  await mkdir(right);
  await writeFile(join(left, 'b'), 'hello');
  await writeFile(join(left, 'a'), 'world');
  await writeFile(join(right, 'a'), 'world');
  await writeFile(join(right, 'b'), 'hello');
  assert.equal(await computeFileSha256(join(left, 'b')), '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  const digest = await computeDirectorySha256(left);
  assert.equal(digest, await computeDirectorySha256(right));
  await rename(join(right, 'b'), join(right, 'c'));
  assert.notEqual(digest, await computeDirectorySha256(right));
  await symlink(join(left, 'a'), join(right, 'external'));
  await assert.rejects(computeDirectorySha256(right), /unsupported|symbolic/i);
});

test('resolves a pinned local manifest from the same bytes that were hashed', async (t) => {
  const dir = await disposableDir(t);
  const worktree = join(dir, 'worktree');
  const live = join(worktree, '.svega', 'packs', 'release');
  const file = join(live, 'svega-pack.json');
  await mkdir(live, { recursive: true });
  await writeFile(file, JSON.stringify(manifest));
  const sha256 = await computeDirectorySha256(live);
  const handle = await open(file);
  const identity = await handle.stat();
  const read = handle.readFile;
  const prototype: Pick<typeof handle, 'readFile'> = Object.getPrototypeOf(handle);
  await handle.close();
  let edited = false;
  t.mock.method(prototype, 'readFile', async function (this: typeof handle) {
    const bytes = await read.call(this);
    const stat = await this.stat();
    if (!edited && stat.dev === identity.dev && stat.ino === identity.ino) {
      edited = true;
      await writeFile(file, JSON.stringify({ ...manifest, name: 'Changed live' }));
    }
    return bytes;
  });
  const registration = { id: 'release', source: './.svega/packs/release', sha256, addedAt: '2026-12-04' };
  const options = { cachePacksDir: join(dir, 'cache'), worktreeRoot: worktree, offline: true };
  const pack = await resolvePackSource(registration, options);
  assert.equal(edited, true);
  assert.deepEqual(pack.manifest, manifest);
  assert.equal(pack.sha256, sha256);
  assert.equal(pack.cached, false);
  assert.notEqual(pack.packDir, live);
  assert.equal(await computeDirectorySha256(pack.packDir), sha256);
  assert.deepEqual(JSON.parse(await readFile(join(pack.packDir, 'svega-pack.json'), 'utf8')), manifest);
  await assert.rejects(resolvePackSource({ ...registration, source: 'file:' + live }, options), /SHA-256 mismatch/i);
  await assert.rejects(resolvePackSource({ ...registration, source: '../cache' }, options), /worktree/i);
});

test('rejects a pack cache inside the target worktree before writing', async (t) => {
  const dir = await disposableDir(t);
  const root = join(dir, 'worktree');
  const alias = join(dir, 'cache-alias');
  await mkdir(root);
  await symlink(root, alias);
  const pack = join(root, 'pack');
  await mkdir(pack);
  await writeFile(join(pack, 'svega-pack.json'), JSON.stringify(manifest));
  const registration = { id: 'release', source: './pack', addedAt: '2026-12-04' };
  for (const cachePacksDir of [join(root, 'cache'), join(alias, 'cache')]) {
    await assert.rejects(resolvePackSource(registration, { worktreeRoot: root, cachePacksDir }), /cache.*worktree/i);
  }
  await assert.rejects(open(join(root, 'cache')), { code: 'ENOENT' });
});

test('offline and failed remote refreshes use the previously verified cache', async (t) => {
  const dir = await disposableDir(t);
  const registration = { id: 'release', source: 'internal:release', addedAt: '2026-12-04' };
  const options = { cachePacksDir: join(dir, 'cache'), customResolvers: [{ scheme: 'internal', command: ['fixture', '${dest}'] }] };
  let attempts = 0;
  const unavailable = async () => {
    attempts++;
    throw new Error('Resolver unavailable');
  };
  await assert.rejects(resolvePackSource(registration, { ...options, executor: unavailable, offline: true }), /offline.*cache/i);
  assert.equal(attempts, 0);
  const fresh = await resolvePackSource(registration, { ...options, executor: async (_command, [dest]) => {
    assert.ok(dest);
    await writeFile(join(dest, 'svega-pack.json'), JSON.stringify(manifest));
  } });
  const pinned = { ...registration, sha256: fresh.sha256 };
  const offline = await resolvePackSource(pinned, { ...options, executor: unavailable, offline: true });
  assert.deepEqual(offline, { ...fresh, cached: true });
  assert.equal(attempts, 0);
  assert.deepEqual(await resolvePackSource(pinned, { ...options, executor: unavailable }), offline);
  assert.equal(attempts, 1);
  await writeFile(join(fresh.packDir, 'svega-pack.json'), JSON.stringify({ ...manifest, name: 'Tampered cache' }));
  await assert.rejects(resolvePackSource(pinned, { ...options, offline: true }), /SHA-256 mismatch/i);
});

test('resolves pinned HTTPS JSON and expands credentials on the source origin', async (t) => {
  const dir = await disposableDir(t);
  const artifact = join(dir, 'download.json');
  const json = JSON.stringify(manifest);
  await writeFile(artifact, json);
  const sha256 = await computeFileSha256(artifact);
  const source = 'https://example.org/policy';
  const registration = {
    id: 'release', source, sha256, addedAt: '2026-12-04', headers: { 'X-Token': 'env:PACK_TOKEN', Accept: 'application/json' },
  };
  const fetch = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (String(input) === source) {
      assert.equal(headers.get('X-Token'), 'example');
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status: 302, headers: { Location: 'https://download.example.org/bundle' } });
    }
    assert.equal(String(input), 'https://download.example.org/bundle');
    assert.equal(headers.has('X-Token'), false);
    return new Response(json, { status: 200 });
  });
  const options = { cachePacksDir: join(dir, 'cache'), env: { PACK_TOKEN: 'example' } };
  const result = await resolvePackSource(registration, options);
  assert.deepEqual(result.manifest, manifest);
  assert.equal(result.sha256, sha256);
  assert.deepEqual(await resolvePackSource(registration, { ...options, env: {}, offline: true }), { ...result, cached: true });
  assert.equal(fetch.mock.callCount(), 2);
});

test('resolves cloud objects with aws, gcloud, or the gsutil fallback', async (t) => {
  const dir = await disposableDir(t);
  const calls: string[] = [];
  let hasGcloud = true;
  const options = {
    cachePacksDir: join(dir, 'cache'),
    executor: async (command: string, args: readonly string[]) => {
      calls.push(command);
      const [uri, dest] = args.slice(-2);
      assert.ok(uri?.includes('://bucket/'));
      assert.ok(dest);
      if (command === 'gcloud' && !hasGcloud) throw Object.assign(new Error('missing gcloud'), { code: 'ENOENT' });
      await writeFile(dest, JSON.stringify(manifest));
    },
  };
  for (const source of ['s3://bucket/release.json', 'gs://bucket/release.json']) {
    const registration = { id: 'release', source, addedAt: '2026-12-04' };
    assert.deepEqual((await resolvePackSource(registration, options)).manifest, manifest);
  }
  hasGcloud = false;
  assert.deepEqual((await resolvePackSource({
    id: 'release', source: 'gs://bucket/other.json', addedAt: '2026-12-04',
  }, options)).manifest, manifest);
  assert.deepEqual(calls, ['aws', 'gcloud', 'gcloud', 'gsutil']);
});
