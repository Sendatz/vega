import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TrustStore } from '../types.js';
import {
  createDefaultProjectScopeConfig,
  defaultProjectConfigPath,
  loadProjectScopeConfig,
  matchWorkspaceScope,
  parseGitRemoteOrgRepo,
  readRepoOverlayConfig,
  saveProjectScopeConfig,
  type ProjectScopeConfig,
  type RepoOverlayConfig,
} from './project-config.js';
import {
  addTrustedSource,
  isTrustedSource,
  removeTrustedSource,
} from './trust.js';

async function withScratch(run: (directory: string) => Promise<void>): Promise<void> {
  const root = process.env.SVEGA_CACHE_DIR || tmpdir();
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'svega-config-proj-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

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
