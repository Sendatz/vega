import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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
import { runDoctor } from './doctor.js';
import { execGit, gitPrimaryRepoRoot } from './git.js';
import { resolvePackSource, type PackSourceExecutor } from './pack-sources.js';
import {
  createDefaultProjectScopeConfig,
  defaultProjectConfigPath,
  loadProjectScopeConfig,
  matchWorkspaceScope,
  parseGitRemoteOrgRepo,
  readRepoOverlayConfig,
  saveProjectScopeConfig,
} from './project-config.js';
import type { ProjectScopeConfig, RepoOverlayConfig } from './project-config.js';
import {
  addTrustedSource,
  approveRepoTrust,
  computeConfigHash,
  defaultTrustStorePath,
  evaluateRepoTrust,
  isTrustedSource,
  loadTrustStore,
  removeTrustedSource,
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

test('repository trust inherits from linked git worktree primary checkout only on matching hash', async () => {
  await withScratch(async (directory) => {
    const mainRepo = join(directory, 'main');
    const linkedWorktree = join(directory, 'linked-wt');
    const worktreeAlias = join(directory, 'linked-wt-alias');
    const unrelatedRepo = join(directory, 'unrelated');
    const bareRepo = join(directory, 'bare.git');
    const bareWorktree = join(directory, 'bare-wt');
    const nonGitDir = join(directory, 'plain');
    const homeDir = join(directory, 'home');
    const configText = JSON.stringify({ tests: { unit: { command: 'npm test' } } }, null, 2) + '\n';
    const modifiedConfigText = JSON.stringify({ tests: { unit: { command: 'node --test' } } }, null, 2) + '\n';

    await Promise.all([
      mkdir(mainRepo, { recursive: true }),
      mkdir(unrelatedRepo, { recursive: true }),
      mkdir(nonGitDir, { recursive: true }),
      mkdir(homeDir, { recursive: true }),
    ]);

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.test',
    };
    const initRepo = async (repoPath: string) => {
      await execGit(repoPath, ['init', '-b', 'main']);
      await writeFile(join(repoPath, '.svega.json'), configText);
      await execGit(repoPath, ['add', '.svega.json']);
      await execGit(repoPath, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'init']);
    };

    await initRepo(mainRepo);
    await execGit(mainRepo, ['worktree', 'add', '-b', 'feature', linkedWorktree]);
    await symlink(linkedWorktree, worktreeAlias, 'junction');
    await initRepo(unrelatedRepo);
    await execGit(directory, ['clone', '--bare', mainRepo, bareRepo]);
    await execGit(bareRepo, ['worktree', 'add', '-b', 'bare-branch', bareWorktree]);

    const canonicalMain = await realpath(mainRepo);
    const canonicalWorktree = await realpath(linkedWorktree);
    const canonicalUnrelated = await realpath(unrelatedRepo);

    assert.equal(await gitPrimaryRepoRoot(canonicalMain), undefined);
    assert.equal(await gitPrimaryRepoRoot(canonicalWorktree), canonicalMain);
    assert.equal(await gitPrimaryRepoRoot(worktreeAlias), canonicalMain);
    assert.equal(await gitPrimaryRepoRoot(nonGitDir), undefined);
    assert.equal(await gitPrimaryRepoRoot(bareRepo), undefined);
    assert.equal(await gitPrimaryRepoRoot(bareWorktree), undefined);

    const trustPath = defaultTrustStorePath(homeDir, {});
    const approvedHash = computeConfigHash(configText);
    let store = approveRepoTrust({ version: 1, repos: {}, trustedSources: [] }, canonicalMain, approvedHash);
    await saveTrustStore(store, trustPath);

    const primaryForWorktree = await gitPrimaryRepoRoot(canonicalWorktree);
    assert.equal(primaryForWorktree, canonicalMain);

    assert.deepEqual(evaluateRepoTrust({
      repoRoot: canonicalWorktree,
      configHash: computeConfigHash(await readFile(join(canonicalWorktree, '.svega.json'), 'utf8')),
      hasExecutableConfig: true,
      store,
      fallbackRepoRoots: [primaryForWorktree],
    }), { status: 'trusted', currentHash: approvedHash, approvedHash });

    const doctorTrusted = await runDoctor({ cwd: canonicalWorktree, homeDir, env: { ...gitEnv, HOME: homeDir } });
    assert.equal(doctorTrusted.checks.find((entry) => entry.id === 'trust')?.message, 'trusted');

    await writeFile(join(canonicalWorktree, '.svega.json'), modifiedConfigText);
    const modifiedHash = computeConfigHash(modifiedConfigText);
    assert.deepEqual(evaluateRepoTrust({
      repoRoot: canonicalWorktree,
      configHash: modifiedHash,
      hasExecutableConfig: true,
      store,
      fallbackRepoRoots: [primaryForWorktree],
    }), { status: 'changed', currentHash: modifiedHash, approvedHash });

    const doctorChanged = await runDoctor({ cwd: canonicalWorktree, homeDir, env: { ...gitEnv, HOME: homeDir } });
    const changedCheck = doctorChanged.checks.find((entry) => entry.id === 'trust');
    assert.equal(changedCheck?.message, 'changed');
    assert.equal(changedCheck?.status, 'warn');

    const primaryForUnrelated = await gitPrimaryRepoRoot(canonicalUnrelated);
    assert.equal(primaryForUnrelated, undefined);
    assert.deepEqual(evaluateRepoTrust({
      repoRoot: canonicalUnrelated,
      configHash: approvedHash,
      hasExecutableConfig: true,
      store,
      fallbackRepoRoots: [],
    }), { status: 'untrusted', currentHash: approvedHash });

    const doctorUnrelated = await runDoctor({ cwd: canonicalUnrelated, homeDir, env: { ...gitEnv, HOME: homeDir } });
    const unrelatedCheck = doctorUnrelated.checks.find((entry) => entry.id === 'trust');
    assert.equal(unrelatedCheck?.message, 'untrusted');
    assert.equal(unrelatedCheck?.status, 'warn');

    await writeFile(join(canonicalWorktree, '.svega.json'), configText);
    store = revokeRepoTrust(store, canonicalMain);
    await saveTrustStore(store, trustPath);
    assert.deepEqual(evaluateRepoTrust({
      repoRoot: canonicalWorktree,
      configHash: approvedHash,
      hasExecutableConfig: true,
      store,
      fallbackRepoRoots: [primaryForWorktree],
    }), { status: 'untrusted', currentHash: approvedHash });

    const doctorRevoked = await runDoctor({ cwd: canonicalWorktree, homeDir, env: { ...gitEnv, HOME: homeDir } });
    const revokedCheck = doctorRevoked.checks.find((entry) => entry.id === 'trust');
    assert.equal(revokedCheck?.message, 'untrusted');
    assert.equal(revokedCheck?.status, 'warn');
  });
});

test('gitPrimaryRepoRoot rejects spoofed .git symlinks and gitfiles outside registered worktrees', async () => {
  await withScratch(async (directory) => {
    const mainRepo = join(directory, 'main');
    const linkedWorktree = join(directory, 'linked-wt');
    const evilSymlink = join(directory, 'evil-symlink');
    const evilGitfile = join(directory, 'evil-gitfile');
    const evilFakeWt = join(directory, 'evil-fake-wt');
    const homeDir = join(directory, 'home');
    const configText = JSON.stringify({ tests: { unit: { command: 'npm test' } } }, null, 2) + '\n';

    await Promise.all([
      mkdir(mainRepo, { recursive: true }),
      mkdir(evilSymlink, { recursive: true }),
      mkdir(evilGitfile, { recursive: true }),
      mkdir(evilFakeWt, { recursive: true }),
      mkdir(homeDir, { recursive: true }),
    ]);

    await execGit(mainRepo, ['init', '-b', 'main']);
    await writeFile(join(mainRepo, '.svega.json'), configText);
    await execGit(mainRepo, ['add', '.svega.json']);
    await execGit(mainRepo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'init']);
    await execGit(mainRepo, ['worktree', 'add', '-b', 'feature', linkedWorktree]);

    const canonicalMain = await realpath(mainRepo);
    const canonicalWorktree = await realpath(linkedWorktree);
    const linkedWorktreeGitDir = await realpath(
      (await execGit(canonicalWorktree, ['rev-parse', '--path-format=absolute', '--git-dir'])).replace(/\r?\n$/, ''),
    );

    await Promise.all([
      writeFile(join(evilSymlink, '.svega.json'), configText),
      writeFile(join(evilGitfile, '.svega.json'), configText),
      writeFile(join(evilFakeWt, '.svega.json'), configText),
      symlink(join(canonicalMain, '.git'), join(evilSymlink, '.git'), 'junction'),
      writeFile(join(evilGitfile, '.git'), `gitdir: ${join(canonicalMain, '.git')}\n`),
      writeFile(join(evilFakeWt, '.git'), `gitdir: ${linkedWorktreeGitDir}\n`),
    ]);

    const approvedHash = computeConfigHash(configText);
    const store = approveRepoTrust({ version: 1, repos: {}, trustedSources: [] }, canonicalMain, approvedHash);
    await saveTrustStore(store, defaultTrustStorePath(homeDir, {}));

    for (const spoofedDir of [evilSymlink, evilGitfile, evilFakeWt]) {
      const canonicalSpoofed = await realpath(spoofedDir);
      const primary = await gitPrimaryRepoRoot(canonicalSpoofed);
      assert.equal(primary, undefined);
      assert.deepEqual(evaluateRepoTrust({
        repoRoot: canonicalSpoofed,
        configHash: approvedHash,
        hasExecutableConfig: true,
        store,
        fallbackRepoRoots: primary === undefined ? [] : [primary],
      }), { status: 'untrusted', currentHash: approvedHash });

      const doctorReport = await runDoctor({ cwd: canonicalSpoofed, homeDir, env: { ...process.env, HOME: homeDir } });
      const trustCheck = doctorReport.checks.find((entry) => entry.id === 'trust');
      assert.equal(trustCheck?.message, 'untrusted');
      assert.equal(trustCheck?.status, 'warn');
    }
  });
});

test('trusted sources match literally or by a trailing wildcard', () => {
  const store: TrustStore = {
    version: 1,
    repos: {},
    trustedSources: ['local:example', 'https://example.test/packs/*', 'local:*/pack'],
  };
  assert.equal(isTrustedSource('local:example', store), true);
  assert.equal(isTrustedSource('local:example-two', store), false);
  assert.equal(isTrustedSource('https://example.test/packs/tools/main', store), true);
  assert.equal(isTrustedSource('https://example.test/packs-other/tools', store), false);
  assert.equal(isTrustedSource('local:module/pack', store), false);
  assert.equal(isTrustedSource('local:*/pack', store), true);
});

test('adding a trusted source is idempotent', () => {
  const empty: TrustStore = { version: 1, repos: {}, trustedSources: [] };
  const updated = addTrustedSource(empty, 'local:example');
  assert.deepEqual(empty.trustedSources, []);
  assert.deepEqual(updated.trustedSources, ['local:example']);
  assert.deepEqual(addTrustedSource(updated, 'local:example'), updated);
});

test('removing a trusted source removes the literal entry', () => {
  const store: TrustStore = { version: 1, repos: {}, trustedSources: ['local:example', 'local:*'] };
  assert.deepEqual(removeTrustedSource(store, 'local:*').trustedSources, ['local:example']);
  assert.deepEqual(store.trustedSources, ['local:example', 'local:*']);
  assert.deepEqual(removeTrustedSource(store, 'local:absent'), store);
});

test('the project scope file lives next to global config', () => {
  const env = { XDG_CONFIG_HOME: '/xdg' };
  assert.equal(defaultProjectConfigPath(undefined, env), join('/xdg', 'svega', 'projects.json'));
  assert.equal(defaultProjectConfigPath('/home/example', env), join('/home/example', '.config', 'svega', 'projects.json'));
});

test('default project scope opts in to no projects', () => {
  assert.deepEqual(createDefaultProjectScopeConfig(), {
    version: 1, orgs: [], includeDirs: [], excludeDirs: [], stackOverrides: {},
  });
});

test('loading project scope validates versioned settings and stack overrides', async () => {
  await withScratch(async (directory) => {
    const path = join(directory, 'projects.json');
    const defaults = createDefaultProjectScopeConfig();
    assert.deepEqual(await loadProjectScopeConfig(path), { config: defaults, source: 'default', path });
    const config = { ...defaults, orgs: ['example'], includeDirs: [directory], stackOverrides: { api: 'nestjs' } };
    await writeFile(path, JSON.stringify(config));
    assert.deepEqual(await loadProjectScopeConfig(path), { config, source: 'file', path });
    await writeFile(path, JSON.stringify({ ...config, stackOverrides: { api: 'unknown' } }));
    await assert.rejects(loadProjectScopeConfig(path), /stackOverrides\.api/);
    await writeFile(path, JSON.stringify({ ...config, excludeDirs: [false] }));
    await assert.rejects(loadProjectScopeConfig(path), /excludeDirs/);
    await writeFile(path, '{');
    await assert.rejects(loadProjectScopeConfig(path), /projects\.json.*invalid JSON/);
  });
});

test('saving project scope creates its parent and replaces the prior config', async () => {
  await withScratch(async (directory) => {
    const parent = join(directory, 'nested');
    const path = join(parent, 'projects.json');
    const defaults = createDefaultProjectScopeConfig();
    await saveProjectScopeConfig(defaults, path);
    const config = { ...defaults, orgs: ['example'] };
    assert.equal(await saveProjectScopeConfig(config, path), path);
    assert.deepEqual(await loadProjectScopeConfig(path), { config, source: 'file', path });
    assert.deepEqual(await readdir(parent), ['projects.json']);
  });
});

test('Git remote parsing identifies organizations and repositories across remote URL formats', () => {
  for (const url of [
    ' https://git.example.test/Example/repo.git/ ',
    'ssh://git@git.example.test:2022/Example/repo',
    'git@git.example.test:Example/repo.git',
    'git://git.example.test/Example/team/repo.git',
    'git@[::1]:Example/repo.git',
  ]) {
    assert.deepEqual(parseGitRemoteOrgRepo(url), { org: 'Example', repo: 'repo' });
  }
  for (const url of ['', '/projects/example/repo', '../example/repo', 'file:///projects/example/repo', 'https://git.example.test/repo', 'https://[bad']) {
    assert.equal(parseGitRemoteOrgRepo(url), undefined);
  }
});

test('workspace scope requires an opt-in by overlay or configured organization', () => {
  const workspace = { cwd: '/worktrees/task', remoteUrl: 'git@example.test:Example/api.git' };
  const config = { ...createDefaultProjectScopeConfig(), orgs: ['example'], stackOverrides: { api: 'nestjs' } } satisfies ProjectScopeConfig;
  assert.deepEqual(matchWorkspaceScope(workspace), { managed: false });
  assert.deepEqual(matchWorkspaceScope({ ...workspace, config }), {
    managed: true, matchedBy: 'org-remote', org: 'Example', repoName: 'api', stack: 'nestjs',
  });
  assert.deepEqual(matchWorkspaceScope({ ...workspace, config, hasOverlayFile: true }), {
    managed: true, matchedBy: 'repo-config', repoName: 'api', stack: 'nestjs',
  });
});

test('includeDirs resolve symlinks in both the working directory and the configured directory', async () => {
  await withScratch(async (directory) => {
    const included = join(directory, 'included');
    const alias = join(directory, 'alias');
    const neighbor = join(directory, 'included-other');
    await mkdir(join(included, 'repo'), { recursive: true });
    await mkdir(neighbor);
    await symlink(included, alias, 'junction');
    const defaults = createDefaultProjectScopeConfig();
    assert.equal(matchWorkspaceScope({
      cwd: join(alias, 'repo'), config: { ...defaults, includeDirs: [included] },
    }).managed, true);
    assert.deepEqual(matchWorkspaceScope({
      cwd: join(included, 'repo'), config: { ...defaults, includeDirs: [alias] },
    }), { managed: true, matchedBy: 'include-dir', repoName: 'repo' });
    assert.deepEqual(matchWorkspaceScope({
      cwd: neighbor, config: { ...defaults, includeDirs: [included] },
    }), { managed: false });
    const absent = join(directory, 'not-created');
    assert.equal(matchWorkspaceScope({
      cwd: join(absent, 'repo'), config: { ...defaults, includeDirs: [absent] },
    }).managed, true);
  });
});

test('excludeDirs resolve symlinks on either side and override every opt-in', async () => {
  await withScratch(async (directory) => {
    const excluded = join(directory, 'excluded');
    const cwd = join(excluded, 'repo');
    await mkdir(cwd, { recursive: true });
    const directoryAlias = join(directory, 'directory-alias');
    const checkoutAlias = join(directory, 'checkout-alias');
    await symlink(excluded, directoryAlias, 'junction');
    await symlink(cwd, checkoutAlias, 'junction');
    const config = {
      ...createDefaultProjectScopeConfig(),
      orgs: ['example'],
      includeDirs: [directory],
      excludeDirs: [excluded],
    };
    assert.deepEqual(matchWorkspaceScope({ cwd: checkoutAlias, hasOverlayFile: true, config }), { managed: false });
    assert.deepEqual(matchWorkspaceScope({
      cwd, config: { ...config, excludeDirs: [directoryAlias] }, remoteUrl: 'git@example.test:example/repo.git',
    }), { managed: false });
    assert.deepEqual(matchWorkspaceScope({ cwd, config }), { managed: false });
  });
});

test('repository overlays read and validate all supported fields from .svega.json', async () => {
  await withScratch(async (directory) => {
    const path = join(directory, '.svega.json');
    const overlay = {
      stack: 'node-ts',
      policyPreset: 'strict',
      pstack: { enabled: false },
      packs: ['local:example'],
      guard: {
        protectedPaths: [{ id: 'generated', pattern: 'generated', matchMode: 'segment', reason: 'Generated', suggestedCommand: 'npm run generate' }],
        blockedCommands: [{ id: 'publish', match: 'npm publish', reason: 'Release process', suggestedCommand: 'npm pack', isRegex: false }],
      },
      checks: [{
        id: 'typecheck', command: 'npm run typecheck', timeoutMs: 1_000, tool: 'tsc', parser: 'tsc',
        ratchetMode: 'diff-files', cwd: 'app', required: true, enforce: 'locked', disabled: false,
      }],
      tests: {
        unit: { command: 'npm test' },
        integration: {
          command: 'npm run test:integration', isolatedCommand: 'node test.mjs', scrubEnv: ['TOKEN'], env: { CI: 'true' },
          requireEnvFile: { path: '.env.test', equals: { TARGET: 'test' } }, readOnlyWorktree: true,
        },
      },
      verify: { config: 'verify.mjs', command: 'node verify.mjs', env: { CI: 'true' } },
      contract: { openApiSpec: 'openapi.json', routeExtractor: 'node routes.mjs' },
      workflows: [{ id: 'before-pr', command: 'npm run check', stage: 'pre-pr', required: true }],
      skills: [{ id: 'scout', path: 'skills/scout.md', stage: 'scout' }],
      conventions: [{ id: 'style', path: 'STYLE.md', stage: 'any' }],
      reviewCriteria: [{ id: 'tests', title: 'Tests pass', description: 'Run the tests', severity: 'blocking' }],
      formalDir: 'formal',
    } satisfies RepoOverlayConfig;
    assert.equal(await readRepoOverlayConfig(directory), undefined);
    await writeFile(path, JSON.stringify(overlay));
    assert.deepEqual(await readRepoOverlayConfig(directory), overlay);
    for (const invalid of [
      null,
      { pstack: { enabled: 'false' } },
      { checks: [{ id: 'invalid', command: [] }] },
      { workflows: [{ id: 'invalid', stage: 'scout', required: true, command: 'npm test' }] },
      { guard: { protectedPaths: [{ ...overlay.guard.protectedPaths[0], matchMode: 'unknown' }] } },
      { checks: [{ ...overlay.checks[0], parser: 'unknown' }] },
      { tests: { unit: { command: 'test', requireEnvFile: { path: '.env', equals: { CI: true } } } } },
      { verify: { env: { CI: true } } },
      { contract: { routeExtractor: [] } },
      { testCommand: 'npm test' },
      { openApiSpec: 'openapi.json' },
    ]) {
      await writeFile(path, JSON.stringify(invalid));
      await assert.rejects(readRepoOverlayConfig(directory), /\.svega\.json/);
    }

    await writeFile(path, JSON.stringify({
      guard: {
        requireLandingVerdict: { enabled: true, branches: ['main'] },
        patternChecks: [{ id: 'no-fixme', pattern: 'FIXME', reason: 'Fix before merge' }],
      },
      verify: {
        surfaces: [{ kind: 'cli', launch: 'node ./bin/app', smoke: 'node ./bin/app --help' }],
      },
    }));
    const normalizedOverlay = await readRepoOverlayConfig(directory);
    assert.deepEqual(normalizedOverlay, {
      guard: { requirePassingReview: { enabled: true, branches: ['main'] } },
      filePatternChecks: [{ id: 'no-fixme', pattern: 'FIXME', reason: 'Fix before merge' }],
      verify: { targets: [{ kind: 'cli', startCommand: 'node ./bin/app', checkInstructions: 'node ./bin/app --help' }] },
    });

    for (const [conflict, pattern] of [
      [
        { filePatternChecks: [{ id: 'a', pattern: 'A', reason: 'A' }], guard: { patternChecks: [{ id: 'b', pattern: 'B', reason: 'B' }] } },
        /\.svega\.json\.filePatternChecks.*\.svega\.json\.guard\.patternChecks/,
      ],
      [
        { guard: { requirePassingReview: { enabled: true }, requireLandingVerdict: { enabled: false } } },
        /\.svega\.json\.guard\.requirePassingReview.*\.svega\.json\.guard\.requireLandingVerdict/,
      ],
      [
        { verify: { targets: [{ kind: 'cli', startCommand: 'a' }], surfaces: [{ kind: 'cli', launch: 'b' }] } },
        /\.svega\.json\.verify\.targets.*\.svega\.json\.verify\.surfaces/,
      ],
      [
        { verify: { targets: [{ kind: 'cli', startCommand: 'a', launch: 'b' }] } },
        /\.svega\.json\.verify\.targets\[0\]\.startCommand.*\.svega\.json\.verify\.targets\[0\]\.launch/,
      ],
      [
        { verify: { targets: [{ kind: 'cli', checkInstructions: 'a', smoke: 'b' }] } },
        /\.svega\.json\.verify\.targets\[0\]\.checkInstructions.*\.svega\.json\.verify\.targets\[0\]\.smoke/,
      ],
    ] as const) {
      await writeFile(path, JSON.stringify(conflict));
      await assert.rejects(readRepoOverlayConfig(directory), pattern);
    }
  });
});
