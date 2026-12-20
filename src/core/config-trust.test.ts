import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { SvegaGlobalConfig, TrustStore } from '../types.js';
import {
  createDefaultSvegaConfig,
  defaultSvegaConfigDir,
  defaultSvegaConfigPath,
  loadSvegaConfig,
  resolvePstackConfig,
  saveSvegaConfig,
  validateSvegaConfig,
} from './config.js';
import { resolvePackSource, type PackSourceExecutor } from './pack-sources.js';
import {
  approveRepoTrust,
  computeConfigHash,
  defaultTrustStorePath,
  evaluateRepoTrust,
  loadTrustStore,
  revokeRepoTrust,
  saveTrustStore,
} from './trust.js';

async function withScratch(run: (directory: string) => Promise<void>): Promise<void> {
  const root = process.env.SVEGA_CACHE_DIR || tmpdir();
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'svega-config-test-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function remotePackFixture(directory: string) {
  const registration = { id: 'release', source: 'fixture:release', addedAt: '' };
  const options = {
    cachePacksDir: join(directory, 'cache'), ttlSeconds: 30, nowMs: Date.parse('2026-01-01T00:00:00Z'),
    customResolvers: [{ scheme: 'fixture', command: ['fetch-pack', '${dest}'] }],
  };
  const remote = { attempts: 0, name: 'Release pack' };
  const executor: PackSourceExecutor = async (_command, [dest]) => {
    remote.attempts++;
    assert.ok(dest);
    await writeFile(join(dest, 'svega-pack.json'), JSON.stringify({ version: 1, id: 'release', name: remote.name, scope: 'org' }));
  };
  return { registration, options: { ...options, executor }, remote };
}

test('serves a fresh pinned remote pack through the TTL boundary without fetching', async () => {
  await withScratch(async (directory) => {
    const { registration, options, remote } = remotePackFixture(directory);
    const first = await resolvePackSource(registration, options);
    remote.attempts = 0;
    const pinned = { ...registration, sha256: first.sha256 };
    const freshOptions = { ...options, nowMs: options.nowMs + 30_000 };
    const fresh = await resolvePackSource(pinned, freshOptions);
    assert.equal(remote.attempts, 0);
    assert.equal(fresh.cached, true);
    assert.equal(fresh.fromCache, true);
    assert.equal(fresh.sha256, first.sha256);
  });
});

test('refreshes an expired pack, checks its pin, and leaves a stale cache available offline', async () => {
  await withScratch(async (directory) => {
    const { registration, options, remote } = remotePackFixture(directory);
    const first = await resolvePackSource(registration, options);
    const pinned = { ...registration, sha256: first.sha256 };
    const expired = { ...options, nowMs: options.nowMs + 30_001 };
    const refreshed = await resolvePackSource(pinned, expired);
    assert.equal(refreshed.fromCache, false);
    assert.equal(refreshed.sha256, first.sha256);
    assert.equal(remote.attempts, 2);
    assert.equal((await resolvePackSource(pinned, expired)).fromCache, true);
    assert.equal(remote.attempts, 2);

    const expiredAgain = { ...expired, nowMs: expired.nowMs + 30_001 };
    remote.name = 'Changed release';
    await assert.rejects(resolvePackSource(pinned, expiredAgain), /SHA-256 mismatch/);
    assert.equal(remote.attempts, 3);
    const unavailable = async () => { throw new Error('Remote unavailable'); };
    await assert.rejects(resolvePackSource(pinned, { ...expiredAgain, executor: unavailable }), /Remote unavailable/);

    const offline = await resolvePackSource(pinned, { ...expiredAgain, offline: true });
    assert.equal(offline.fromCache, true);
    assert.equal(offline.sha256, first.sha256);
    assert.equal(remote.attempts, 3);
  });
});

test('force refreshes a fresh pack, preserving its source index if the pin mismatches', async () => {
  await withScratch(async (directory) => {
    const { registration, options, remote } = remotePackFixture(directory);
    const first = await resolvePackSource(registration, options);
    const pinned = { ...registration, sha256: first.sha256 };
    const forced = { ...options, forceRefresh: true };
    const refreshed = await resolvePackSource(pinned, forced);
    assert.equal(refreshed.fromCache, false);
    assert.equal(refreshed.sha256, first.sha256);
    assert.equal(remote.attempts, 2);

    const sourcesDir = join(options.cachePacksDir, 'sources');
    const [entry] = await readdir(sourcesDir);
    assert.ok(entry);
    const index = join(sourcesDir, entry);
    const previous = await readFile(index, 'utf8');
    remote.name = 'Changed release';
    await assert.rejects(resolvePackSource(pinned, { ...forced, nowMs: options.nowMs + 1 }), /SHA-256 mismatch/);
    assert.equal(remote.attempts, 3);
    assert.equal(await readFile(index, 'utf8'), previous);

    const offline = await resolvePackSource(pinned, { ...forced, offline: true });
    assert.equal(offline.fromCache, true);
    assert.equal(offline.sha256, first.sha256);
    assert.equal(remote.attempts, 3);
  });
});

test('validates active pack TTLs before resolving a source', async () => {
  await withScratch(async (directory) => {
    const { registration, options, remote } = remotePackFixture(directory);
    for (const ttlSeconds of [-1, NaN, Infinity]) {
      await assert.rejects(resolvePackSource(registration, { ...options, ttlSeconds }), /ttlSeconds.*finite.*non-negative/);
    }
    assert.equal(remote.attempts, 0);
    await assert.rejects(resolvePackSource({ ...registration, source: 'file:missing' }, { ...options, ttlSeconds: -1 }),
      /ttlSeconds.*finite.*non-negative/);
  });
});

test('global config paths follow XDG unless a home is supplied', () => {
  const env = { XDG_CONFIG_HOME: '/xdg' };
  assert.equal(defaultSvegaConfigDir(undefined, env), join('/xdg', 'svega'));
  assert.equal(defaultSvegaConfigPath(undefined, env), join('/xdg', 'svega', 'config.json'));
  assert.equal(defaultSvegaConfigDir('/home/example', env), join('/home/example', '.config', 'svega'));
  assert.equal(defaultSvegaConfigDir(undefined, { XDG_CONFIG_HOME: '' }), join(homedir(), '.config', 'svega'));
});

test('global config defaults to standard policy with automatic pstack', () => {
  assert.deepEqual(createDefaultSvegaConfig(), {
    version: 1,
    pstack: { mode: 'auto' },
    policyPreset: 'standard',
    packResolvers: [],
  });
});

test('global config validates policy and resolver commands at the JSON boundary', () => {
  const config = {
    ...createDefaultSvegaConfig(),
    pstack: { mode: 'off' },
    policyPreset: 'strict',
    packResolvers: [{ scheme: 'local', command: ['read-pack', ''], description: 'Local packs' }],
    lastInitVersion: '0.2.0',
  };
  assert.deepEqual(validateSvegaConfig(config), config);
  for (const invalid of [
    null,
    { ...config, version: 2 },
    { ...config, pstack: { mode: false } },
    { ...config, policyPreset: 'custom' },
    { ...config, packResolvers: [{ scheme: 'local', command: [] }] },
    { ...config, packResolvers: [{ scheme: 'local', command: ['read-pack', 2] }] },
    { ...config, lastInitVersion: 'not-semver' },
    { ...config, lastInitVersion: 2 },
  ]) {
    assert.throws(() => validateSvegaConfig(invalid), /config|pstack|policyPreset|packResolvers|lastInitVersion/i);
  }
});

test('loading global config defaults only when the file is absent', async () => {
  await withScratch(async (directory) => {
    const path = join(directory, 'config.json');
    const defaults = createDefaultSvegaConfig();
    assert.deepEqual(await loadSvegaConfig(path), { config: defaults, source: 'default', path });
    const config = { ...defaults, policyPreset: 'off' };
    await writeFile(path, JSON.stringify(config));
    assert.deepEqual(await loadSvegaConfig(path), { config, source: 'file', path });
    await writeFile(path, '{');
    await assert.rejects(loadSvegaConfig(path), /config\.json.*invalid JSON/);
    await writeFile(path, '{}');
    await assert.rejects(loadSvegaConfig(path), /version/);
  });
});

test('saving global config replaces a file and cleans up temporary writes', async () => {
  await withScratch(async (directory) => {
    const parent = join(directory, 'nested');
    const path = join(parent, 'config.json');
    await saveSvegaConfig(createDefaultSvegaConfig(), path);
    const config = { ...createDefaultSvegaConfig(), policyPreset: 'strict' } satisfies SvegaGlobalConfig;
    assert.equal(await saveSvegaConfig(config, path), path);
    assert.deepEqual((await loadSvegaConfig(path)).config, config);
    const blockedPath = join(parent, 'blocked');
    await mkdir(blockedPath);
    await assert.rejects(saveSvegaConfig(config, blockedPath));
    assert.deepEqual((await readdir(parent)).sort(), ['blocked', 'config.json']);
  });
});

test('pstack uses the first recognized setting from env, CLI, repo, and global config', () => {
  for (const value of ['0', 'false', 'off', ' OFF ']) {
    assert.deepEqual(resolvePstackConfig({
      detected: true, env: { SVEGA_PSTACK: value }, cliMode: 'on', repoEnabled: true, globalMode: 'on',
    }), { detected: true, enabled: false, mode: 'off', source: 'env' });
  }
  for (const value of ['1', 'true', 'on']) {
    assert.deepEqual(resolvePstackConfig({
      detected: false, env: { SVEGA_PSTACK: value }, cliMode: 'off', repoEnabled: false, globalMode: 'off',
    }), { detected: false, enabled: true, mode: 'on', source: 'env' });
  }
  assert.deepEqual(resolvePstackConfig({
    detected: false, env: { SVEGA_PSTACK: 'auto' }, cliMode: 'on', repoEnabled: true, globalMode: 'on',
  }), { detected: false, enabled: false, mode: 'auto', source: 'env' });
  assert.deepEqual(resolvePstackConfig({
    detected: true, env: { SVEGA_PSTACK: 'invalid' }, cliMode: 'auto', repoEnabled: false, globalMode: 'off',
  }), { detected: true, enabled: true, mode: 'auto', source: 'cli' });
  assert.deepEqual(resolvePstackConfig({
    detected: true, env: {}, repoEnabled: false, globalMode: 'on', skillPath: '/skills', adapterPath: '/adapter',
  }), { detected: true, enabled: false, mode: 'off', source: 'repo', skillPath: '/skills', adapterPath: '/adapter' });
  assert.deepEqual(resolvePstackConfig({ detected: false, env: {}, repoEnabled: true, globalMode: 'off' }),
    { detected: false, enabled: true, mode: 'on', source: 'repo' });
  assert.deepEqual(resolvePstackConfig({ detected: true, env: {}, globalMode: 'off' }),
    { detected: true, enabled: false, mode: 'off', source: 'global' });
  assert.deepEqual(resolvePstackConfig({ detected: true, env: {} }),
    { detected: true, enabled: true, mode: 'auto', source: 'default' });
});

test('the trust store lives next to global config', () => {
  const env = { XDG_CONFIG_HOME: '/xdg' };
  assert.equal(defaultTrustStorePath(undefined, env), join('/xdg', 'svega', 'trust.json'));
  assert.equal(defaultTrustStorePath('/home/example', env), join('/home/example', '.config', 'svega', 'trust.json'));
});

test('config hashing uses SHA-256 and recursively sorts JSON object keys', () => {
  assert.equal(computeConfigHash('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const config = { z: [{ z: 'value', a: null }, 2, 1], a: { 2: true, 10: false } };
  assert.equal(computeConfigHash(config), computeConfigHash('{"a":{"10":false,"2":true},"z":[{"a":null,"z":"value"},2,1]}'));
  assert.equal(computeConfigHash(config), computeConfigHash({ a: { 10: false, 2: true }, z: [{ a: null, z: 'value' }, 2, 1] }));
  assert.notEqual(computeConfigHash(config), computeConfigHash({ ...config, z: [1, 2, { z: 'value', a: null }] }));
});

test('loading trust defaults to no approvals and rejects invalid records', async () => {
  await withScratch(async (directory) => {
    const path = join(directory, 'trust.json');
    const empty: TrustStore = { version: 1, repos: {}, trustedSources: [] };
    assert.deepEqual(await loadTrustStore(path), empty);
    const repoRoot = join(directory, 'repo');
    const store: TrustStore = {
      ...empty,
      repos: { [repoRoot]: { repoRoot, configHash: computeConfigHash({}), approvedAt: '2026-01-01T00:00:00.000Z' } },
      trustedSources: ['local:example'],
    };
    await writeFile(path, JSON.stringify(store));
    assert.deepEqual(await loadTrustStore(path), store);
    await writeFile(path, JSON.stringify({ ...store, repos: { [repoRoot]: { repoRoot, configHash: 'wrong' } } }));
    await assert.rejects(loadTrustStore(path), /trust record/i);
    await writeFile(path, '{');
    await assert.rejects(loadTrustStore(path), /trust\.json.*invalid JSON/);
  });
});

test('saving trust persists exactly the supplied approvals', async () => {
  await withScratch(async (directory) => {
    const path = join(directory, 'nested', 'trust.json');
    const repoRoot = join(directory, 'repo');
    const store: TrustStore = {
      version: 1,
      repos: { [repoRoot]: { repoRoot, configHash: computeConfigHash({}), approvedAt: '2026-01-01T00:00:00.000Z' } },
      trustedSources: ['local:example'],
    };
    assert.equal(await saveTrustStore(store, path), path);
    assert.deepEqual(await loadTrustStore(path), store);
    const empty: TrustStore = { version: 1, repos: {}, trustedSources: [] };
    await saveTrustStore(empty, path);
    assert.deepEqual(await loadTrustStore(path), empty);
    assert.deepEqual(await readdir(join(directory, 'nested')), ['trust.json']);
  });
});

test('repository trust invalidates an approval after executable config changes', () => {
  const repoRoot = '/projects/example';
  const approvedHash = computeConfigHash({ tests: { unit: { command: 'npm test' } } });
  const currentHash = computeConfigHash({ tests: { unit: { command: 'node --test' } } });
  const store: TrustStore = {
    version: 1,
    repos: { [repoRoot]: { repoRoot, configHash: approvedHash, approvedAt: '2026-01-01T00:00:00.000Z' } },
    trustedSources: ['*'],
  };
  assert.deepEqual(evaluateRepoTrust({ repoRoot, configHash: currentHash, hasExecutableConfig: false, store }),
    { status: 'not-needed', currentHash });
  assert.deepEqual(evaluateRepoTrust({ repoRoot, configHash: approvedHash, hasExecutableConfig: true, store }),
    { status: 'trusted', currentHash: approvedHash, approvedHash });
  assert.deepEqual(evaluateRepoTrust({ repoRoot, configHash: currentHash, hasExecutableConfig: true, store }),
    { status: 'changed', currentHash, approvedHash });
  assert.deepEqual(evaluateRepoTrust({ repoRoot: '/projects/other', configHash: approvedHash, hasExecutableConfig: true, store }),
    { status: 'untrusted', currentHash: approvedHash });
});

test('repository approval replaces only the matching repository digest', () => {
  const store: TrustStore = { version: 1, repos: {}, trustedSources: ['local:example'] };
  const repoRoot = '/projects/example';
  const approvedAt = '2026-01-01T00:00:00.000Z';
  const firstHash = computeConfigHash('first');
  const configHash = computeConfigHash('second');
  const first = approveRepoTrust(store, repoRoot, firstHash, approvedAt);
  const second = approveRepoTrust(first, repoRoot + '/.', configHash, approvedAt);
  assert.deepEqual(store.repos, {});
  assert.deepEqual(first.repos, { [repoRoot]: { repoRoot, configHash: firstHash, approvedAt } });
  assert.deepEqual(second.repos, { [repoRoot]: { repoRoot, configHash, approvedAt } });
  assert.deepEqual(second.trustedSources, store.trustedSources);
  assert.equal(evaluateRepoTrust({ repoRoot, configHash, hasExecutableConfig: true, store: second }).status, 'trusted');
  assert.throws(() => approveRepoTrust(store, repoRoot, 'invalid'), /SHA-256/);
});

test('revoking trust removes only the repository approval', () => {
  const empty: TrustStore = { version: 1, repos: {}, trustedSources: ['local:example'] };
  const configHash = computeConfigHash('config');
  const other = approveRepoTrust(empty, '/projects/other', configHash);
  const repoRoot = '/projects/example';
  const approved = approveRepoTrust(other, repoRoot, configHash);
  const revoked = revokeRepoTrust(approved, repoRoot + '/.');
  assert.deepEqual(revoked, other);
  assert.deepEqual(revokeRepoTrust(revoked, repoRoot), revoked);
  assert.equal(evaluateRepoTrust({ repoRoot, configHash, hasExecutableConfig: true, store: revoked }).status, 'untrusted');
});
