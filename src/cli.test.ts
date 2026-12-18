import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cliVersion, runCli } from './cli.js';
import { initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { copyDirSync, resolveCacheRoot } from './core/cache.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import { acquireLock, releaseLock } from './core/lock.js';
import { computeDirectorySha256 } from './core/pack-sources.js';
import type { GithubRulesetConfig } from './core/review-proof.js';
import { configuredUnitTest, missionTestBinary } from './mission-exercise.test.fixture.js';
import type { PreparedMissionRun } from './runners/mission.js';

async function invoke(...args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(args, {
    env: { PATH: process.env.PATH },
    stdout: (data) => { stdout += data; },
    stderr: (data) => { stderr += data; },
  });
  return { code, stdout, stderr };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'svega-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  const git = (...args: string[]) => {
    const fast = tryExecGitSyncInProcess(cwd, args);
    if (fast !== undefined) return Buffer.from(fast, 'utf8');
    return execFileSync('git', args, { cwd, stdio: 'pipe' });
  };
  initCommittedGitRepo(cwd, {}, 'Initial commit');
  return { cwd, home, root, git };
}

test('doctor reports readiness through the installed entrypoint', (t) => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(home, '.claude'));
  const result = spawnSync(process.execPath, ['bin/svega', 'doctor', '--cwd', cwd, '--home', home, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, NODE_COMPILE_CACHE: join(resolveCacheRoot(), 'v8-compile-cache') },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"id": "baseline"/);
  assert.match(result.stdout, /"id": "harnesses"/);
  assert.match(result.stdout, /"id": "orchestrators"/);
  assert.match(result.stdout, /"id": "locks"/);
  assert.match(result.stdout, /"id": "trust"/);
  assert.match(result.stdout, /"id": "pstack"/);
  assert.match(result.stdout, /"id": "packs"/);
  assert.match(result.stdout, /"harness": "claude"/);
});

test('init dry-run plans onboarding without modifying home or repository', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const result = await invoke('init', '--cwd', cwd, '--home', home, '--dry-run', '--json');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /"dryRun": true/);
  assert.match(result.stdout, /"implement": "claude"/);
  assert.match(result.stdout, /"review": "codex"/);
  assert.deepEqual(readdirSync(home).sort(), ['.claude', '.codex']);
  assert.equal(git('status', '--porcelain').toString(), '');
});

test('init writes routing, preferences, baseline and Zero-MCP harness settings', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const result = await invoke('init', '--cwd', cwd, '--home', home, '--no-pstack', '--preset', 'strict', '--yes', '--json');
  assert.equal(result.code, 0, result.stderr);
  const config = readFileSync(join(home, '.config/svega/config.json'), 'utf8');
  assert.match(config, /"mode": "off"/);
  assert.match(config, /"policyPreset": "strict"/);
  const agents = readFileSync(join(home, '.config/svega/agents.json'), 'utf8');
  assert.match(agents, /"implement": "claude"/);
  assert.match(agents, /"review": "codex"/);
  const bin = fileURLToPath(new URL('../bin/svega', import.meta.url));
  const word = /^[\w./-]+$/.test(bin) ? bin : `'${bin.replaceAll("'", `'"'"'`)}'`;
  const settings: { hooks: { PreToolUse: unknown } } = JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8'));
  assert.deepEqual(settings.hooks.PreToolUse, [{ matcher: 'Bash|Shell|Edit|Write|MultiEdit|NotebookEdit|apply_patch', hooks: [{ type: 'command', command: `${word} hook claude` }] }]);
  assert.ok(readdirSync(join(home, '.claude/skills')).includes('svega'));
  assert.match(result.stdout, /"message": "0 baseline fingerprints"/);
  assert.equal(git('status', '--porcelain').toString(), '');
});

test('config set pstack off persists the mode under the selected home', async (t) => {
  const { cwd, home } = fixture(t);
  const args = ['--cwd', cwd, '--home', home, '--json'];
  const result = await invoke('config', 'set', 'pstack', 'off', ...args);
  assert.equal(result.code, 0, result.stderr);
  const shown = await invoke('config', 'show', ...args);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /"mode": "off"/);
});

test('trust approval follows the exact repository config hash', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const path = join(cwd, '.svega.json');
  writeFileSync(path, JSON.stringify({ tests: { unit: { command: 'exit 0' } } }));
  const before = await invoke('trust', 'status', ...options);
  assert.equal(before.code, 0, before.stderr);
  assert.match(before.stdout, /"status": "untrusted"/);
  const approved = await invoke('trust', 'approve', ...options);
  assert.equal(approved.code, 0, approved.stderr);
  assert.match(approved.stdout, /"status": "trusted"/);
  writeFileSync(path, JSON.stringify({ tests: { unit: { command: 'exit 1' } } }));
  const changed = await invoke('trust', 'status', ...options);
  assert.equal(changed.code, 0, changed.stderr);
  assert.match(changed.stdout, /"status": "changed"/);
});

test('check blocks unapproved dependency-cruiser settings and still runs the TypeScript policy audit', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const config = join(cwd, '.dependency-cruiser.cjs');
  writeFileSync(config, 'module.exports = { forbidden: [] };');
  writeFileSync(join(cwd, 'index.ts'), 'export const value = (input: any) => input;');
  writeFileSync(join(cwd, 'tsconfig.json'), '{}');

  const blocked = await invoke('check', '--full', '--preset', 'strict', ...options);
  assert.equal(blocked.code, 1, blocked.stderr);
  assert.match(blocked.stdout, /\.dependency-cruiser\.cjs.*svega trust approve/);
  assert.match(blocked.stdout, /ts\/no-explicit-any/);
  assert.match(blocked.stdout, /"tool": "suppression"/);

  const approved = await invoke('trust', 'approve', ...options);
  assert.equal(approved.code, 0, approved.stderr);
  assert.match(approved.stdout, /"status": "trusted"/);
  const doctor = await invoke('doctor', ...options);
  assert.match(doctor.stdout, /"id": "trust",\s+"status": "ok",\s+"message": "trusted"/);
  const checked = await invoke('check', '--full', ...options);
  assert.equal(checked.code, 0, checked.stderr || checked.stdout);
  assert.match(checked.stdout, /--config \.dependency-cruiser\.cjs/);

  writeFileSync(config, 'module.exports = {};');
  const changed = await invoke('trust', 'status', ...options);
  assert.match(changed.stdout, /"status": "changed"/);
});

test('an installed check runs the hoisted TypeScript compiler outside the target repository', (t) => {
  const { cwd, home, root } = fixture(t);
  const modules = join(root, 'install', 'node_modules');
  const installation = join(modules, '@sendatz', 'vega');
  mkdirSync(installation, { recursive: true });
  cpSync('package.json', join(installation, 'package.json'));
  const copyProdDist = (srcDir: string, dstDir: string): void => {
    mkdirSync(dstDir, { recursive: true });
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      const s = join(srcDir, entry.name);
      const d = join(dstDir, entry.name);
      if (entry.isDirectory()) copyProdDist(s, d);
      else if (entry.isFile() && entry.name.endsWith('.js') && !entry.name.includes('.test.')) copyFileSync(s, d, constants.COPYFILE_FICLONE);
    }
  };
  copyProdDist('dist', join(installation, 'dist'));
  copyDirSync(join('node_modules', 'typescript'), join(modules, 'typescript'));
  writeFileSync(join(cwd, 'index.ts'), 'export const answer: number = 42;');
  writeFileSync(join(cwd, 'tsconfig.json'), '{}');
  const result = spawnSync(process.execPath, [join(installation, 'dist', 'cli.js'),
    'check', '--full', '--cwd', cwd, '--home', home, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, NODE_COMPILE_CACHE: join(resolveCacheRoot(), 'v8-compile-cache') },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /typescript(?:\\\\|\/)bin(?:\\\\|\/)tsc/);
});

test('nightly-audit reports committed TypeScript errors in a clean checkout', async (t) => {
  const { cwd, home, git } = fixture(t);
  writeFileSync(join(cwd, 'index.ts'), 'export const answer: string = 42;');
  writeFileSync(join(cwd, 'tsconfig.json'), '{}');
  git('add', 'index.ts', 'tsconfig.json');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add TypeScript project');
  assert.equal(git('status', '--porcelain').toString(), '');
  const report = await invoke('nightly-audit', '--cwd', cwd, '--home', home, '--json');
  assert.equal(report.code, 1, report.stderr || report.stdout);
  assert.match(report.stdout, /"ruleId": "TS2322"/);
  assert.equal(git('status', '--porcelain').toString(), '');
});

test('pack scaffold can be validated, registered, explained, and evaluated', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const directory = join(root, 'pack');
  const scaffold = await invoke('pack', 'init', 'team-rules', '--scope', 'team', '--out', directory, ...options);
  assert.equal(scaffold.code, 0, scaffold.stderr);
  const manifest = join(directory, 'svega-pack.json');
  assert.match(readFileSync(manifest, 'utf8'), /"scope": "team"/);
  writeFileSync(manifest, JSON.stringify({
    version: 1, id: 'team-rules', name: 'Team rules', scope: 'team',
    guard: { protectedPaths: [{ id: 'generated', pattern: '**/generated/**', reason: 'Generated files', suggestedCommand: 'generate' }] },
  }));
  const valid = await invoke('pack', 'validate', directory, ...options);
  assert.equal(valid.code, 0, valid.stderr);
  const added = await invoke('pack', 'add', directory, ...options);
  assert.equal(added.code, 0, added.stderr);
  const explained = await invoke('pack', 'explain', ...options);
  assert.equal(explained.code, 0, explained.stderr);
  assert.match(explained.stdout, /"packId": "team-rules"/);
  const guard = await invoke('pack', 'test-guard', directory, '--write', 'src/generated/file.ts', ...options);
  assert.equal(guard.code, 2, guard.stderr);
  assert.match(guard.stdout, /"ruleId": "generated"/);
});

test('pack validate requires a declared OpenAPI asset and accepts a bundle containing it', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const directory = join(root, 'pack');
  const spec = 'api/openapi.json';
  mkdirSync(join(directory, 'api'), { recursive: true });
  writeFileSync(join(directory, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'api-rules', name: 'API rules', scope: 'team', contract: { openApiSpec: spec },
  }));

  const missing = await invoke('pack', 'validate', directory, ...options);
  assert.equal(missing.code, 1, missing.stdout);
  for (const detail of ['api-rules', 'contract.openApiSpec', spec, directory]) {
    assert.ok(missing.stderr.includes(detail), missing.stderr);
  }

  writeFileSync(join(directory, spec), '{}');
  const archive = join(root, 'pack.tgz');
  const bundled = await invoke('pack', 'bundle', directory, '--out', archive, ...options);
  assert.equal(bundled.code, 0, bundled.stderr);
  const valid = await invoke('pack', 'validate', archive, ...options);
  assert.equal(valid.code, 0, valid.stderr);
});

test('pack validate checks pack-relative verify configs and defers external absolute paths', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const directory = join(root, 'pack');
  const config = 'playwright.config.mjs';
  mkdirSync(directory);
  const setConfig = (value: string) => writeFileSync(join(directory, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'ui-rules', name: 'UI rules', scope: 'team', verify: { config: value },
  }));

  setConfig(config);
  const missing = await invoke('pack', 'validate', directory, ...options);
  assert.equal(missing.code, 1, missing.stdout);
  for (const detail of ['ui-rules', 'verify.config', config, directory]) {
    assert.ok(missing.stderr.includes(detail), missing.stderr);
  }

  writeFileSync(join(directory, config), 'export default {};');
  const valid = await invoke('pack', 'validate', directory, ...options);
  assert.equal(valid.code, 0, valid.stderr);

  setConfig(join(root, 'external.config.mjs'));
  const external = await invoke('pack', 'validate', directory, ...options);
  assert.equal(external.code, 0, external.stderr);
});

test('pack validate treats a standalone manifest as a distribution without assets', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const directory = join(root, 'pack');
  const manifest = join(directory, 'svega-pack.json');
  mkdirSync(directory);
  writeFileSync(join(directory, 'asset.json'), '{}');
  const base = { version: 1, id: 'asset-rules', name: 'Asset rules', scope: 'team' };
  for (const asset of ['svega-pack.json', 'asset.json']) {
    for (const [field, capability] of [
      ['contract.openApiSpec', { contract: { openApiSpec: asset } }],
      ['verify.config', { verify: { config: asset } }],
    ] as const) {
      writeFileSync(manifest, JSON.stringify({ ...base, ...capability }));
      const bundled = await invoke('pack', 'validate', directory, ...options);
      assert.equal(bundled.code, 0, bundled.stderr);

      const standalone = await invoke('pack', 'validate', manifest, ...options);
      assert.equal(standalone.code, 1, standalone.stdout);
      assert.match(standalone.stderr, /standalone manifest/);
      for (const detail of [base.id, field, asset, manifest]) {
        assert.ok(standalone.stderr.includes(detail), standalone.stderr);
      }
    }
  }
});

test('pack validate resolves both asset fields within the pack regardless of caller cwd', async (t) => {
  const { cwd, home, root } = fixture(t);
  const caller = join(cwd, 'nested');
  const directory = join(root, 'pack');
  const outside = join(root, 'outside.json');
  const manifest = join(directory, 'svega-pack.json');
  mkdirSync(caller);
  mkdirSync(join(directory, 'folder'), { recursive: true });
  writeFileSync(outside, '{}');
  writeFileSync(join(caller, 'caller-only.json'), '{}');

  for (const [value, reason] of [
    ['link.json', /inside/],
    ['../outside.json', /inside/],
    ['caller-only.json', /no such file/i],
    ['folder', /regular file/],
    [outside, /inside/],
  ] as const) {
    for (const [field, capability] of [
      ['contract.openApiSpec', { contract: { openApiSpec: value } }],
      ['verify.config', { verify: { config: value } }],
    ] as const) {
      if (field === 'verify.config' && value === outside) continue;
      writeFileSync(manifest, JSON.stringify({
        version: 1, id: 'boundary-rules', name: 'Boundary rules', scope: 'team', ...capability,
      }));
      const link = join(directory, 'link.json');
      if (value === 'link.json') symlinkSync(outside, link);
      const result = await invoke('pack', 'validate', '../../pack', '--cwd', caller, '--home', home);
      if (value === 'link.json') rmSync(link);
      assert.equal(result.code, 1, result.stdout);
      assert.match(result.stderr, reason);
      for (const detail of ['boundary-rules', field, value, directory]) {
        assert.ok(result.stderr.includes(detail), result.stderr);
      }
    }
  }
});

test('pack validate inspects a verify config without loading it', async (t) => {
  const { cwd, home, root } = fixture(t);
  const directory = join(root, 'pack');
  const config = 'playwright.config.mjs';
  const sentinel = join(root, 'config-loaded');
  mkdirSync(directory);
  writeFileSync(join(directory, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'ui-rules', name: 'UI rules', scope: 'team', verify: { config: `${'${packDir}'}/${config}` },
  }));
  writeFileSync(join(directory, config), `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(sentinel)}, 'loaded');
    export default {};
  `);
  const valid = await invoke('pack', 'validate', directory, '--cwd', cwd, '--home', home);
  assert.equal(valid.code, 0, valid.stderr);
  assert.equal(existsSync(sentinel), false);
});

test('pack sync honors TTL for a pinned pack from a counting resolver', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home];
  const manifest = join(root, 'source.json');
  const fetches = join(root, 'fetches');
  const resolver = join(root, 'resolver.cjs');
  const pack = { version: 1, id: 'release', name: 'Release pack', scope: 'team' };
  writeFileSync(manifest, JSON.stringify(pack));
  writeFileSync(resolver, `
    const { appendFileSync, copyFileSync } = require('node:fs');
    const { join } = require('node:path');
    const [dest, source, counter] = process.argv.slice(2);
    appendFileSync(counter, 'fetch\\n');
    copyFileSync(source, join(dest, 'svega-pack.json'));
  `);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const config = await invoke('config', 'add-resolver', 'fixture', ...options,
    '--command', process.execPath, resolver, '${dest}', manifest, fetches);
  assert.equal(config.code, 0, config.stderr);
  const added = await invoke('pack', 'add', 'fixture:release', '--id', 'release', ...options, '--json');
  assert.equal(added.code, 0, added.stderr);
  const { sha256 } = JSON.parse(added.stdout);
  assert.equal(readFileSync(fetches, 'utf8'), 'fetch\n');

  now++;
  const fresh = await invoke('pack', 'sync', '--ttl-seconds', '3600', ...options, '--json');
  assert.equal(fresh.code, 0, fresh.stderr);
  assert.partialDeepStrictEqual(JSON.parse(fresh.stdout), [{ id: 'release', sha256, fromCache: true }]);
  const freshText = await invoke('pack', 'sync', '--ttl-seconds', '3600', ...options);
  assert.equal(freshText.code, 0, freshText.stderr);
  assert.match(freshText.stdout, /release — cache hit/);
  assert.equal(readFileSync(fetches, 'utf8'), 'fetch\n');

  const stale = await invoke('pack', 'sync', '--ttl-seconds', '0', ...options, '--json');
  assert.equal(stale.code, 0, stale.stderr);
  assert.partialDeepStrictEqual(JSON.parse(stale.stdout), [{ id: 'release', sha256, fromCache: false }]);
  assert.equal(readFileSync(fetches, 'utf8'), 'fetch\nfetch\n');

  const invalid = await invoke('pack', 'sync', '--ttl-seconds=-1', ...options);
  assert.equal(invalid.code, 1, invalid.stdout);
  assert.match(invalid.stderr, /--ttl-seconds must be an integer of at least 0/);
  assert.match((await invoke('pack', 'sync', '--help')).stdout, /--ttl-seconds <n>/);

  writeFileSync(manifest, JSON.stringify({ ...pack, name: 'Changed release' }));
  now++;
  const mismatched = await invoke('pack', 'sync', '--ttl-seconds', '0', ...options);
  assert.equal(mismatched.code, 1, mismatched.stdout);
  assert.match(mismatched.stderr, /SHA-256 mismatch/);
  const forced = await invoke('pack', 'sync', '--ttl-seconds', '3600', '--force', ...options);
  assert.equal(forced.code, 0, forced.stderr);
  assert.match(forced.stdout, /release — refreshed/);
  const repinned = await invoke('pack', 'sync', '--ttl-seconds', '3600', ...options, '--json');
  assert.equal(repinned.code, 0, repinned.stderr);
  assert.notEqual(JSON.parse(repinned.stdout)[0]?.sha256, sha256);
  assert.equal(readFileSync(fetches, 'utf8'), 'fetch\nfetch\nfetch\nfetch\n');
});

test('pack test-guard resolves a write from a subdirectory against the Git root', async (t) => {
  const { cwd, home, root } = fixture(t);
  const src = join(cwd, 'src');
  mkdirSync(src);
  const manifest = join(root, 'svega-pack.json');
  writeFileSync(manifest, JSON.stringify({
    version: 1, id: 'team-rules', name: 'Team rules', scope: 'team',
    guard: { protectedPaths: [{ id: 'exact-file', pattern: 'src/generated.ts', matchMode: 'exact', enforce: 'locked',
      reason: 'Generated file', suggestedCommand: 'generate' }] },
  }));
  const preview = (path: string) => invoke('pack', 'test-guard', manifest, '--write', path, '--cwd', src, '--home', home, '--json');
  for (const path of ['generated.ts', join(src, 'generated.ts')]) {
    const result = await preview(path);
    assert.equal(result.code, 2, result.stderr || result.stdout);
    assert.match(result.stdout, /"ruleId": "exact-file"/);
  }
  assert.equal((await preview(join(root, 'outside', 'src', 'generated.ts'))).code, 0);
});

test('context JSON reports the repository, active policy, and discovered ecosystem', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.agents/skills/poteto-mode'), { recursive: true });
  writeFileSync(join(home, '.agents/skills/poteto-mode/SKILL.md'), '# Pstack');
  writeFileSync(join(cwd, 'AGENTS.md'), '# Repository conventions');
  const result = await invoke('context', '--cwd', cwd, '--home', home, '--no-pstack', '--json');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /"enabled": false/);
  assert.match(result.stdout, /"detected": true/);
  assert.match(result.stdout, /"lockedRuleIds": \[/);
  assert.match(result.stdout, /Repository conventions/);
  assert.match(result.stdout, /"baseRef": "HEAD"/);
  assert.match(result.stdout, new RegExp(`"baseSha": "${git('rev-parse', 'HEAD').toString().trim()}"`));
  assert.match(result.stdout, /"changedFiles":\s*\[\s*"AGENTS.md"\s*\]/);
  for (const key of ['repo', 'pstack', 'policy', 'conventions', 'repoSkills', 'extensions', 'skills', 'harnesses', 'routing', 'orchestrators', 'execution', 'outcomes']) {
    assert.match(result.stdout, new RegExp(`"${key}":`));
  }
});

test('check blocks unapproved overlay checks and reports newly added suppressions', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ checks: [{ id: 'fixture', command: 'printf "fixture ran"' }] }));
  const blocked = await invoke('check', ...options);
  assert.equal(blocked.code, 1, blocked.stderr);
  assert.doesNotMatch(blocked.stdout, /"stdout": "fixture ran"/);
  assert.match(blocked.stdout, /require.*trust/i);
  assert.equal((await invoke('trust', 'approve', ...options)).code, 0);
  const passed = await invoke('check', ...options);
  assert.equal(passed.code, 0, passed.stderr);
  assert.match(passed.stdout, /"tool": "custom"/);
  writeFileSync(join(cwd, 'added.ts'), '// @ts-ignore\nexport {};\n');
  const rejected = await invoke('check', '--files', 'added.ts', ...options);
  assert.equal(rejected.code, 1, rejected.stderr);
  assert.match(rejected.stdout, /"tool": "suppression"/);
  assert.match(rejected.stdout, /"file": "added.ts"/);
});

test('strict mission preparation and headless execution reject identical runner targets', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  const options = ['--cwd', cwd, '--home', home, '--prompt', 'Review the project', '--builder', 'claude', '--verifier', 'claude'];
  for (const action of ['prepare', 'run']) {
    const result = await invoke('mission', action, '--require-distinct-verifier', ...options);
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /requires an independent verifier distinct from the builder/);
  }
  assert.equal(git('worktree', 'list', '--porcelain').toString().match(/^worktree /gm)?.length, 1);
  assert.match((await invoke('mission', '--help')).stdout, /--allow-same-verifier/);
});

test('mission prepare, gate, and finalize share persistent worktree state', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const policy = {
    tests: { unit: { command: configuredUnitTest } },
    workflows: [{ id: 'post-check', stage: 'post-build', command: 'cat "${packDir}/workflow.txt"', required: true }],
  };
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify(policy));
  writeFileSync(join(cwd, 'workflow.txt'), 'approved workflow ran');
  git('add', '.svega.json', 'workflow.txt');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Configure unit test');
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Review the project', '--job-id', 'job-one', ...options);
  assert.equal(prepared.code, 0, prepared.stderr);
  const runId = /"runId": "([^"]+)"/.exec(prepared.stdout)?.[1];
  assert.ok(runId);
  assert.match(prepared.stdout, /"jobId": "job-one"/);
  const blocked = await invoke('mission', 'gate', runId, 'job-one', ...options);
  assert.equal(blocked.code, 1, blocked.stderr);
  assert.match(blocked.stdout, /require approval/);
  assert.doesNotMatch(blocked.stdout, /"stdout": "approved workflow ran"/);
  assert.equal((await invoke('trust', 'approve', ...options)).code, 0);
  const checked = await invoke('mission', 'gate', runId, 'job-one', ...options);
  assert.equal(checked.code, 0, checked.stderr || checked.stdout);
  assert.match(checked.stdout, /"status": "pass"/);
  assert.match(checked.stdout, /\\nok 1 - configured unit test\\n/);
  assert.match(checked.stdout, /"stdout": "approved workflow ran"/);
  const finalized = await invoke('mission', 'finalize', runId, 'job-one', '--verdict', 'reject', '--summary', 'Fixture complete', ...options);
  assert.equal(finalized.code, 0, finalized.stderr);
  assert.match(finalized.stdout, /"verdict": "reject"/);
  assert.equal(git('worktree', 'list', '--porcelain').toString().match(/^worktree /gm)?.length, 1);
});

test('mission gate fails a missing planned policy test without invoking the generic runner', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ tests: { unit: { command: configuredUnitTest } } }));
  git('add', '.svega.json');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Configure unit test');
  const args = ['--cwd', cwd, '--home', home, '--json'];
  const approved = await invoke('trust', 'approve', ...args);
  assert.equal(approved.code, 0, approved.stderr);
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Verify the project', ...args);
  assert.equal(prepared.code, 0, prepared.stderr);
  const plan: PreparedMissionRun = JSON.parse(prepared.stdout);
  const { runId, jobs: [job] } = plan;
  assert.ok(job);
  const fallback = join(root, 'fallback');
  writeFileSync(fallback, '#!/bin/sh\nprintf "Generic fallback ran\\n"\nexit 7\n', { mode: 0o700 });
  const gate = () => invoke('mission', 'gate', runId, job.jobId, '--svega-bin', fallback, ...args);
  const configured = await gate();
  assert.equal(configured.code, 0, configured.stderr || configured.stdout);
  assert.match(configured.stdout, /\\nok 1 - configured unit test\\n/);

  rmSync(join(job.worktreePath, '.svega.json'));
  const missing = await gate();
  assert.equal(missing.code, 1, missing.stderr || missing.stdout);
  assert.doesNotMatch(missing.stdout, /Generic fallback ran/);
  assert.match(missing.stdout, /No test command for mode/);

  await t.test('a legacy persisted policy test also fails without the generic runner', async () => {
    const gateCommands = job.gateCommands.map((command) => command.kind === 'test'
      ? { kind: command.kind, mode: command.mode } : command);
    writeFileSync(join(home, '.cache/svega/runs', `${runId}.json`), JSON.stringify({
      ...plan, jobs: [{ ...job, gateCommands }],
    }));
    const legacy = await gate();
    assert.equal(legacy.code, 1, legacy.stderr || legacy.stdout);
    assert.doesNotMatch(legacy.stdout, /Generic fallback ran/);
    assert.match(legacy.stdout, /No test command for mode/);
  });
});

test('mission fixture runs its own failing assertion even when a glob matches a passing sibling', (t) => {
  const { cwd, root } = fixture(t);
  const target = join(root, 'fixture[1]');
  const decoy = join(root, 'fixture1');
  mkdirSync(target);
  mkdirSync(decoy);
  writeFileSync(join(cwd, 'result.txt'), 'actual');
  const binary = missionTestBinary(target, 'result.txt', 'expected');
  missionTestBinary(decoy, 'result.txt', 'actual');

  const result = spawnSync(binary, [], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 5_000 });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stdout, /^not ok 1 - Built-in test ran$/m);
  assert.match(result.stdout, /ERR_ASSERTION/);
});

test('mission gate keeps a planned built-in test when the source later configures the same mode', async (t) => {
  const { cwd, home, root } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const args = ['--cwd', cwd, '--home', home, '--json'];
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Verify the project', '--test-mode', 'unit', ...args);
  assert.equal(prepared.code, 0, prepared.stderr);
  const { runId, jobs: [job] }: PreparedMissionRun = JSON.parse(prepared.stdout);
  assert.ok(job);

  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ tests: { unit: { command: 'printf "source unit test"' } } }));
  const fallback = missionTestBinary(root);
  const gate = await invoke('mission', 'gate', runId, job.jobId, '--svega-bin', fallback, ...args);
  assert.equal(gate.code, 0, gate.stderr || gate.stdout);
  assert.match(gate.stdout, /\\nok 1 - Built-in test ran\\n/);
  assert.deepEqual(job.gateCommands.find(({ kind }) => kind === 'test'), { kind: 'test', mode: 'unit', requireConfigured: false });
});

test('mission prepare delivers discovered repository conventions from the job worktree', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const convention = '.claude/rules/comments.md';
  mkdirSync(join(cwd, '.claude/rules'), { recursive: true });
  writeFileSync(join(cwd, convention), 'Explain public invariants in comments.\n');
  git('add', convention);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add comment conventions');
  writeFileSync(join(cwd, convention), 'Only present in the source checkout.\n');

  const prepared = await invoke('mission', 'prepare', '--prompt', 'Review the project', '--cwd', cwd, '--home', home, '--json');
  assert.equal(prepared.code, 0, prepared.stderr);
  const { jobs: [job] }: PreparedMissionRun = JSON.parse(prepared.stdout);
  assert.ok(job);
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Explain public invariants in comments/);
    assert.match(prompt, /Follow explicit user instructions and locked governance rules/);
    assert.match(prompt, /Among instructions of equal authority, target repository conventions take precedence over generic external style advice/);
    assert.ok(prompt.includes(join(job.worktreePath, convention)));
    assert.ok(!prompt.includes(join(cwd, convention)));
    assert.doesNotMatch(prompt, /Only present in the source checkout/);
  }
});

test('mission prepare discovers procedures at the selected base', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const build = '.claude/skills/cleanup/SKILL.md';
  const review = '.claude/skills/code-review/SKILL.md';
  const convention = 'CONTRIBUTING.md';
  mkdirSync(join(cwd, '.claude/skills/cleanup'), { recursive: true });
  mkdirSync(join(cwd, '.claude/skills/code-review'), { recursive: true });
  writeFileSync(join(cwd, build), 'Clean up the build artifacts.\n');
  writeFileSync(join(cwd, review), 'Review the interface changes.\n');
  writeFileSync(join(cwd, convention), 'Document public invariants.\n');
  git('add', '.claude', convention);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add procedures');
  const base = git('rev-parse', 'HEAD').toString().trim();
  git('rm', '-r', '.claude', convention);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Remove procedures');

  const prepared = await invoke('mission', 'prepare', '--base', base, '--prompt', 'Review the project', '--cwd', cwd, '--home', home, '--json');
  assert.equal(prepared.code, 0, prepared.stderr);
  const { jobs: [job] }: PreparedMissionRun = JSON.parse(prepared.stdout);
  assert.ok(job);
  assert.equal(job.baseSha, base);
  assert.match(job.builderPrompt, /Clean up the build artifacts/);
  assert.match(job.verifierPrompt, /Review the interface changes/);
  assert.ok(job.builderPrompt.includes(join(job.worktreePath, build)));
  assert.ok(job.verifierPrompt.includes(join(job.worktreePath, review)));
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Document public invariants/);
    assert.ok(prompt.includes(join(job.worktreePath, convention)));
  }
});

test('mission prepare reads repository-local pack procedures from the job worktree', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const checkoutPack = join(cwd, 'policy');
  const outsidePack = join(root, 'outside');
  mkdirSync(outsidePack);
  writeFileSync(join(outsidePack, 'STYLE.md'), 'External file content.\n');
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ packs: ['./policy'] }));
  symlinkSync(outsidePack, checkoutPack, 'dir');
  git('add', '.svega.json', 'policy');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Link the policy folder');
  const redirectedBase = git('rev-parse', 'HEAD').toString().trim();

  rmSync(checkoutPack);
  mkdirSync(checkoutPack);
  writeFileSync(join(checkoutPack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'local-procedures', name: 'Local procedures', scope: 'project',
    conventions: [{ id: 'local-style', path: '${packDir}/STYLE.md', stage: 'any' }],
  }));
  writeFileSync(join(checkoutPack, 'STYLE.md'), 'Document changes to the interface.\n');
  git('add', 'policy');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add the policy pack');
  writeFileSync(join(checkoutPack, 'STYLE.md'), 'Uncommitted source convention.\n');

  const args = ['mission', 'prepare', '--prompt', 'Review the project', '--cwd', cwd, '--home', home, '--json'];
  const prepared = await invoke(...args);
  assert.equal(prepared.code, 0, prepared.stderr);
  const { jobs: [job] }: PreparedMissionRun = JSON.parse(prepared.stdout);
  assert.ok(job);
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Document changes to the interface/);
    assert.ok(prompt.includes(join(job.worktreePath, 'policy/STYLE.md')));
    assert.doesNotMatch(prompt, /Uncommitted source convention/);
  }

  const redirected = await invoke(...args, '--base', redirectedBase);
  assert.equal(redirected.code, 1);
  assert.match(redirected.stderr, /In-repo pack source must stay inside the worktree/);
  assert.doesNotMatch(redirected.stdout, /External file content|Uncommitted source convention/);
});

function missionPackFixture(t: TestContext) {
  const { cwd, home, root, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const commit = () => {
    git('add', '-A');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Update mission pack');
    return git('rev-parse', 'HEAD').toString().trim();
  };
  const prepare = async (...args: string[]) => {
    const result = await invoke('mission', 'prepare', '--prompt', 'Review the project', '--cwd', cwd, '--home', home, '--json', ...args);
    assert.equal(result.code, 0, result.stderr);
    const { jobs: [job] }: PreparedMissionRun = JSON.parse(result.stdout);
    assert.ok(job);
    return job;
  };
  return { cwd, root, commit, prepare };
}

function writeMissionPack(directory: string, convention: string) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'local-procedures', name: 'Local procedures', scope: 'project',
    conventions: [{ id: 'local-style', path: convention, stage: 'any' }],
  }));
}

test('mission prepare selects procedures from the committed pack manifest', async (t) => {
  const { cwd, commit, prepare } = missionPackFixture(t);
  const pack = join(cwd, 'policy');
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ packs: ['./policy'] }));
  writeMissionPack(pack, 'STYLE.md');
  writeFileSync(join(pack, 'STYLE.md'), 'Document changes to the interface.\n');
  writeFileSync(join(pack, 'OTHER.md'), 'Apply the alternate convention.\n');
  const base = commit();
  writeMissionPack(pack, 'OTHER.md');

  const job = await prepare('--base', base);
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Document changes to the interface/);
    assert.ok(prompt.includes(join(job.worktreePath, 'policy/STYLE.md')));
    assert.doesNotMatch(prompt, /Apply the alternate convention/);
  }
});

test('mission prepare uses packs registered only at the selected base', async (t) => {
  const { cwd, commit, prepare } = missionPackFixture(t);
  const overlay = join(cwd, '.svega.json');
  const pack = join(cwd, 'policy');
  writeFileSync(overlay, JSON.stringify({ packs: ['./policy'] }));
  writeMissionPack(pack, 'STYLE.md');
  writeFileSync(join(pack, 'STYLE.md'), 'Check the selected base convention.\n');
  const base = commit();
  rmSync(overlay);
  commit();

  const job = await prepare('--base', base);
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Check the selected base convention/);
  }
});

test('mission prepare reads procedures from a repository-local pack bundle', async (t) => {
  const { cwd, root, commit, prepare } = missionPackFixture(t);
  const pack = join(root, 'bundle-source');
  writeMissionPack(pack, 'STYLE.md');
  writeFileSync(join(pack, 'STYLE.md'), 'Follow the archived convention.\n');
  execFileSync('tar', ['-czf', join(cwd, 'policy.tgz'), '-C', pack, 'svega-pack.json', 'STYLE.md']);
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ packs: ['./policy.tgz'] }));
  commit();

  const job = await prepare();
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Follow the archived convention/);
  }
});

test('mission prepare delivers stage-specific procedures from the pack and job worktree', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const pack = join(root, 'pack');
  mkdirSync(pack);
  writeFileSync(join(pack, 'STYLE.md'), 'Document backward compatibility.\n');
  writeFileSync(join(pack, 'PLAN.md'), 'Identify the required pre-build inputs.\n');
  writeFileSync(join(pack, 'VERIFY.md'), 'Check each integration boundary.\n');
  writeFileSync(join(pack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'procedures', name: 'Procedures', scope: 'team',
    conventions: [
      { id: 'pack-style', path: '${packDir}/STYLE.md', stage: 'any', repoMatch: 'repo' },
      { id: 'other-style', path: 'STYLE.md', stage: 'any', repoMatch: 'different-repo' },
    ],
    skills: [
      { id: 'plan', path: 'PLAN.md', stage: 'pre-build', required: true },
      { id: 'verify', path: 'VERIFY.md', stage: 'post-build', required: true, repoMatch: 'repo' },
      { id: 'other-skill', path: 'VERIFY.md', stage: 'any', required: true, repoMatch: 'different-repo' },
    ],
  }));
  const added = await invoke('pack', 'add', pack, ...options);
  assert.equal(added.code, 0, added.stderr);
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({
    conventions: [{ id: 'checkout-style', path: 'CHECKOUT.md', stage: 'pre-build' }],
  }));
  writeFileSync(join(cwd, 'CHECKOUT.md'), 'Record the reason for each retry.\n');
  const skills = {
    codereview: 'Validate the integration contracts.',
    cleanup: 'Remove artifacts after the build.',
    translations: 'Update the localization glossary.',
  };
  for (const [name, content] of Object.entries(skills)) {
    const folder = join(cwd, '.claude/skills', name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'SKILL.md'), `${content}\n`);
  }
  git('add', '.svega.json', 'CHECKOUT.md', '.claude');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add checkout convention');

  const prepared = await invoke('mission', 'prepare', '--prompt', 'Review the project', ...options);
  assert.equal(prepared.code, 0, prepared.stderr);
  const { jobs: [job] }: PreparedMissionRun = JSON.parse(prepared.stdout);
  assert.ok(job);
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Document backward compatibility/);
    assert.match(prompt, /Record the reason for each retry/);
    assert.ok(prompt.includes(join(job.worktreePath, 'CHECKOUT.md')));
    assert.ok(!prompt.includes(join(realpathSync(cwd), 'CHECKOUT.md')));
    assert.match(prompt, /Skill .*translations.*optional/);
    assert.doesNotMatch(prompt, /Update the localization glossary/);
    assert.doesNotMatch(prompt, /Convention other-style|Skill other-skill/);
  }
  assert.match(job.builderPrompt, /Skill plan.*pre-build.*required/);
  assert.match(job.builderPrompt, /Identify the required pre-build inputs/);
  assert.match(job.builderPrompt, /Remove artifacts after the build/);
  assert.ok(job.builderPrompt.includes(join(job.worktreePath, '.claude/skills/cleanup/SKILL.md')));
  assert.doesNotMatch(job.builderPrompt, /Skill verify|Skill .*codereview/);
  assert.match(job.verifierPrompt, /Skill verify.*post-build.*required/);
  assert.match(job.verifierPrompt, /Check each integration boundary/);
  assert.match(job.verifierPrompt, /Validate the integration contracts/);
  assert.ok(job.verifierPrompt.includes(join(job.worktreePath, '.claude/skills/codereview/SKILL.md')));
  assert.doesNotMatch(job.verifierPrompt, /Skill plan|Skill .*cleanup/);
});

test('isolated unit tests require an isolated command before running or previewing a fallback', async (t) => {
  const { cwd, home } = fixture(t);
  const marker = join(cwd, 'test-ran');
  writeFileSync(join(cwd, 'index.ts'), 'export {};');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    scripts: { test: 'node -e "require(\'node:fs\').writeFileSync(\'test-ran\', \'\')"' },
  }));
  for (const flags of [[], ['--dry-run']]) {
    const result = await invoke('test', '--mode', 'unit', '--isolated', '--cwd', cwd, '--home', home, '--json', ...flags);
    assert.equal(existsSync(marker), false);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /isolated command/i);
    assert.equal(result.stdout, '');
  }
});

test('runner commands select repository tests, Playwright plans, and OpenAPI contracts', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'exit 19' } }));
  writeFileSync(join(cwd, 'playwright.config.js'), 'throw new Error("dry-run must not load config");');
  writeFileSync(join(cwd, 'openapi.json'), JSON.stringify({ openapi: '3.0.0', paths: { '/api/health': { get: {} } } }));
  writeFileSync(join(cwd, 'client.js'), 'fetch("/api/health");');
  const tests = await invoke('test', '--mode', 'unit', '--dry-run', ...options);
  assert.equal(tests.code, 0, tests.stderr);
  assert.match(tests.stdout, /npm test/);
  const unsupported = await invoke('test', '--mode', 'smoke', ...options);
  assert.equal(unsupported.code, 1);
  assert.match(unsupported.stderr, /Define tests\.smoke in a Policy Pack or \.svega\.json/);
  const playwright = await invoke('verify', '--dry-run', ...options);
  assert.equal(playwright.code, 0, playwright.stderr);
  assert.match(playwright.stdout, /"status": "dry-run"/);
  const contract = await invoke('contract', '--spec', 'openapi.json', ...options);
  assert.equal(contract.code, 0, contract.stderr);
  assert.match(contract.stdout, /"checkedCalls": 1/);
});

test('verify blocks an unapproved auto-detected Playwright config before creating evidence', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  for (const extension of ['js', 'cjs']) {
    const config = `playwright.config.${extension}`;
    writeFileSync(join(cwd, config), 'module.exports = {};');
    const result = await invoke('verify', ...options);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /Playwright.*svega trust approve/);
    assert.deepEqual(readdirSync(home), []);
    const preview = await invoke('verify', '--dry-run', ...options);
    assert.equal(preview.code, 0, preview.stdout);
    assert.ok(preview.stdout.includes(config));
    rmSync(join(cwd, config));
  }
});

test('scout candidates appear in the digest and schedules call a supported mode', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  writeFileSync(join(cwd, 'candidate.ts'), '// @ts-ignore\nexport {};\n');
  const scouted = await invoke('scout', '--lens', 'bugs', ...options);
  assert.equal(scouted.code, 0, scouted.stderr);
  assert.match(scouted.stdout, /candidate\.ts/);
  const digest = await invoke('digest', ...options);
  assert.equal(digest.code, 0, digest.stderr);
  assert.match(digest.stdout, /"nextCandidates": \[\s+\{/);
  const scheduled = await invoke('schedule', '--target', 'cron', '--mode', 'nightly-audit', ...options);
  assert.equal(scheduled.code, 0, scheduled.stderr);
  assert.match(scheduled.stdout, /svega check --full/);
  assert.equal((await invoke('nightly-audit', '--help')).code, 0);
});

test('routing commands persist role assignments and plan single and batch dispatch', async (t) => {
  const { cwd, home, root } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const agents = await invoke('agents', 'set-role', 'review', 'claude', ...options);
  assert.equal(agents.code, 0, agents.stderr);
  const route = await invoke('route', '--role', 'review', ...options);
  assert.equal(route.code, 0, route.stderr);
  assert.match(route.stdout, /"harness": "claude"/);
  const manifest = join(root, 'jobs.json');
  writeFileSync(manifest, JSON.stringify([{ id: 'sample', role: 'implement', prompt: 'Inspect the project' }]));
  const batch = await invoke('batch', manifest, '--dry-run', ...options);
  assert.equal(batch.code, 0, batch.stderr);
  assert.match(batch.stdout, /"id": "sample"/);
  const single = await invoke('run', 'Inspect the project', '--target', 'codex', '--dry-run', ...options);
  assert.equal(single.code, 0, single.stderr);
  assert.match(single.stdout, /"harness": "codex"/);
});

test('scope and extension commands store project configuration outside the worktree', async (t) => {
  const { cwd, home, git } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const scoped = await invoke('scope', 'add-dir', cwd, ...options);
  assert.equal(scoped.code, 0, scoped.stderr);
  assert.match(scoped.stdout, /"includeDirs": \[/);
  const extended = await invoke('extend', 'add-workflow', 'verify-local', '--command', 'printf ok', '--stage', 'pre-pr', ...options);
  assert.equal(extended.code, 0, extended.stderr);
  const listed = await invoke('extend', 'list', ...options);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /"id": "verify-local"/);
  assert.equal(git('status', '--porcelain').toString(), '');
});

test('install can preview, install, and remove a native safety hook', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const preview = await invoke('install', '--harness', 'claude', '--dry-run', ...options);
  assert.equal(preview.code, 0, preview.stderr);
  assert.deepEqual(readdirSync(home), []);
  const installed = await invoke('install', '--harness', 'claude', ...options);
  assert.equal(installed.code, 0, installed.stderr);
  assert.match(installed.stdout, /"hookInstalled": true/);
  const command = spawnSync(process.execPath, ['bin/svega', 'hook', 'claude', ...options], {
    encoding: 'utf8', input: JSON.stringify({ cwd, tool_name: 'Bash', tool_input: { command: 'git push --force' } }),
  });
  assert.equal(command.status, 2, command.stderr);
  assert.match(command.stdout, /"action": "block"/);
  const removed = await invoke('install', '--harness', 'claude', '--uninstall', ...options);
  assert.equal(removed.code, 0, removed.stderr);
  assert.match(removed.stdout, /"hookInstalled": false/);
  const orchestration = await invoke('orchestrators', 'snippet', 'git-worktree', ...options);
  assert.equal(orchestration.code, 0, orchestration.stderr);
  assert.match(orchestration.stdout, /svega check/);
});

test('baseline and log expose gate state from the external cache', async (t) => {
  const { cwd, home, git } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const preview = await invoke('baseline', '--update', '--dry-run', ...options);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /"dryRun": true/);
  assert.deepEqual(readdirSync(home), []);
  const updated = await invoke('baseline', '--update', ...options);
  assert.equal(updated.code, 0, updated.stderr);
  assert.match(updated.stdout, /"fingerprints": \[\]/);
  const checked = await invoke('check', ...options);
  assert.equal(checked.code, 0, checked.stderr);
  const logged = await invoke('log', '--limit', '1', ...options);
  assert.equal(logged.code, 0, logged.stderr);
  assert.match(logged.stdout, /"status": "pass"/);
  assert.equal(git('status', '--porcelain').toString(), '');
});

test('repository-local packs cannot override locked organization policy', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const policy = join(root, 'organization.json');
  const rule = { id: 'protected-schema', pattern: 'schema.sql', reason: 'Organization policy', suggestedCommand: 'generate', enforce: 'locked' };
  writeFileSync(policy, JSON.stringify({
    version: 1, id: 'org-rules', name: 'Organization rules', scope: 'org', guard: { protectedPaths: [rule] },
  }));
  assert.equal((await invoke('pack', 'add', policy, ...options)).code, 0);
  writeFileSync(join(cwd, 'local-pack.json'), JSON.stringify({
    version: 1, id: 'local-rules', name: 'Local rules', scope: 'org',
    guard: { protectedPaths: [{ ...rule, pattern: 'unrelated.sql' }] },
  }));
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ packs: ['local-pack.json'] }));
  const explained = await invoke('pack', 'explain', ...options);
  assert.equal(explained.code, 0, explained.stderr);
  assert.match(explained.stdout, /"pattern": "schema\.sql"/);
  assert.doesNotMatch(explained.stdout, /"pattern": "unrelated\.sql"/);
});

test('onboarding also works before a Git worktree exists', async (t) => {
  const { root, home } = fixture(t);
  const result = await invoke('init', '--cwd', root, '--home', home, '--yes', '--json');
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /"id": "baseline",\s+"status": "warn"/);
  assert.match(readFileSync(join(home, '.config/svega/config.json'), 'utf8'), /"mode": "auto"/);
});

test('an external pack check requires both a registered digest and a trusted source', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const source = join(root, 'checks.json');
  writeFileSync(source, JSON.stringify({
    version: 1, id: 'team-checks', name: 'Team checks', scope: 'team', checks: [{ id: 'smoke', command: 'exit 0' }],
  }));
  assert.equal((await invoke('pack', 'add', source, ...options)).code, 0);
  const blocked = await invoke('check', ...options);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /requires trust approval for team-checks/);
  assert.equal((await invoke('trust', 'add-source', source, ...options)).code, 0);
  const accepted = await invoke('check', ...options);
  assert.equal(accepted.code, 0, accepted.stderr || accepted.stdout);
  writeFileSync(source, JSON.stringify({ version: 1, id: 'team-checks', name: 'Changed', scope: 'team' }));
  const changed = await invoke('check', ...options);
  assert.equal(changed.code, 1);
  assert.match(changed.stderr, /SHA-256 mismatch/);
});

test('pack add checks a supplied release checksum before saving a registration', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const source = join(root, 'policy.json');
  const manifest = JSON.stringify({ version: 1, id: 'team-policy', name: 'Team policy', scope: 'team' });
  writeFileSync(source, manifest);
  const rejected = await invoke('pack', 'add', source, '--sha256', '0'.repeat(64), ...options);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /SHA-256 mismatch/);
  assert.deepEqual(JSON.parse((await invoke('pack', 'list', ...options)).stdout), []);

  const sha256 = createHash('sha256').update(manifest).digest('hex');
  const accepted = await invoke('pack', 'add', source, '--sha256', sha256, ...options);
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.match(accepted.stdout, new RegExp(sha256));
  assert.match((await invoke('pack', '--help')).stdout, /--sha256/);
});

test('check rejects a cache path inside another linked worktree', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  const linked = join(root, 'linked');
  git('worktree', 'add', '--detach', linked, 'HEAD');
  const cache = join(linked, 'cache');
  const attempted = spawnSync(process.execPath, ['bin/svega', 'check', '--cwd', cwd, '--home', home], {
    encoding: 'utf8', env: { ...process.env, SVEGA_CACHE_DIR: cache },
  });
  assert.equal(attempted.status, 1, attempted.stdout);
  assert.match(attempted.stderr, /outside.*worktree/);
  assert.deepEqual(readdirSync(linked), ['.git']);
});

test('global options and help work for a resolver with its own flags', async (t) => {
  const { cwd, home } = fixture(t);
  const help = await invoke('--json', 'config', '--help');
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /add-resolver/);
  const result = await invoke('config', 'add-resolver', 'example', '--command', 'node', '--version', '--cwd', cwd, '--home', home, '--json');
  assert.equal(result.code, 0, result.stderr);
  const values: unknown = JSON.parse(readFileSync(join(home, '.config/svega/config.json'), 'utf8'));
  assert.deepEqual(values, {
    version: 1, pstack: { mode: 'auto' }, policyPreset: 'standard',
    packResolvers: [{ scheme: 'example', command: ['node', '--version'] }],
  });
});

test('headless mission runs the Builder, gate, and Verifier without forwarding signing keys', (t) => {
  const { cwd, home, root, git } = fixture(t);
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.test');
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const binaries = join(root, 'bin');
  mkdirSync(binaries);
  const signingEnv = {
    SVEGA_SIGNING_KEY: 'fixture-signing', SVEGA_VERIFIER_SIGNING_KEY: 'fixture-verifier', SVEGA_ROOT_SIGNING_KEY: 'fixture-root',
  };
  const env = { ...process.env, ...signingEnv, PATH: [binaries, process.env.PATH ?? ''].join(delimiter), SVEGA_FIXTURE_NODE: process.execPath };
  const checkEnv = `if (${JSON.stringify(Object.keys(signingEnv))}.some((key) => key in process.env)) {
  process.stderr.write('Unexpected signing key in subprocess environment');
  process.exit(3);
}`;
  const scripts = {
    claude: 'require("node:fs").writeFileSync("result.txt", "verified\\n");',
    codex: `if (!require('node:fs').existsSync('result.txt')) process.exit(2);
process.stdout.write(JSON.stringify({ verdict: 'approve', summary: 'Verified' }));`,
  };
  if (process.platform === 'win32') {
    const source = join(root, 'fixture.cs');
    const launcher = join(binaries, 'claude.exe');
    writeFileSync(source, `using System;
using System.Diagnostics;
using System.IO;
public class Fixture {
  public static int Main() {
    var script = Path.ChangeExtension(Environment.GetCommandLineArgs()[0], ".cjs");
    var options = new ProcessStartInfo(Environment.GetEnvironmentVariable("SVEGA_FIXTURE_NODE"), "\\\"" + script + "\\\"");
    options.UseShellExecute = false;
    using (var process = Process.Start(options)) {
      process.WaitForExit();
      return process.ExitCode;
    }
  }
}`);
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -Path $env:SVEGA_FIXTURE_SOURCE -OutputAssembly $env:SVEGA_FIXTURE_EXE -OutputType ConsoleApplication'], {
      env: { ...env, SVEGA_FIXTURE_SOURCE: source, SVEGA_FIXTURE_EXE: launcher },
    });
    cpSync(launcher, join(binaries, 'codex.exe'));
  }
  for (const [name, script] of Object.entries(scripts)) {
    if (process.platform === 'win32') writeFileSync(join(binaries, `${name}.cjs`), `${checkEnv}\n${script}`);
    else writeFileSync(join(binaries, name), `#!/usr/bin/env node\n${checkEnv}\n${script}\n`, { mode: 0o700 });
  }
  const result = spawnSync(process.execPath, [
    'bin/svega', 'mission', 'run', '--cwd', cwd, '--home', home, '--prompt', 'Write a result', '--max-fix-rounds', '0',
    '--test-mode', 'unit', '--svega-bin', missionTestBinary(root, 'result.txt', 'verified\n'),
    '--keep-branches', 'none', '--json',
  ], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /\\nok 1 - Built-in test ran\\n/);
  assert.match(result.stdout, /"verdict": "approve"/);
  assert.match(result.stdout, /"finalized": true/);
  assert.equal(git('status', '--porcelain').toString(), '');
});

test('concurrent config writers receive a retryable lock error', async (t) => {
  const { cwd, home } = fixture(t);
  const dir = join(home, '.config/svega');
  const lock = await acquireLock(join(dir, 'locks'), 'cli-config');
  const options = ['--cwd', cwd, '--home', home, '--json'];
  try {
    const blocked = await invoke('config', 'set', 'pstack', 'off', ...options);
    assert.equal(blocked.code, 1, blocked.stdout);
    assert.match(blocked.stderr, /lock/i);
    assert.deepEqual(readdirSync(dir), ['locks']);
  } finally {
    await releaseLock(lock);
  }
  assert.equal((await invoke('config', 'set', 'pstack', 'off', ...options)).code, 0);
});

test('re-running init routes only to currently detected harnesses', async (t) => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const options = ['--cwd', cwd, '--home', home, '--json'];
  assert.equal((await invoke('init', ...options)).code, 0);
  rmSync(join(home, '.codex'), { recursive: true });
  const refreshed = await invoke('init', ...options);
  assert.equal(refreshed.code, 0, refreshed.stderr);
  const agents = readFileSync(join(home, '.config/svega/agents.json'), 'utf8');
  assert.match(agents, /"harness": "claude"/);
  assert.doesNotMatch(agents, /"harness": "codex"/);
});

test('verdict record requires live evidence for a failing decision too', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const rejected = await invoke('verdict', 'record', '--pr', '42', '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'fail', '--summary', 'Unverified', '--base', 'HEAD', ...options);
  assert.equal(rejected.code, 1, rejected.stdout);
  assert.match(rejected.stderr, /live evidence/i);
  assert.deepEqual(JSON.parse((await invoke('verdict', 'list', ...options)).stdout), []);
});

test('init records an absolute svega path in hooks and stays idempotent across repeated runs', async (t) => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  const options = ['--cwd', cwd, '--home', home, '--json'];

  const first = await invoke('init', ...options);
  assert.equal(first.code, 0, first.stderr);
  const second = await invoke('init', ...options);
  assert.equal(second.code, 0, second.stderr);

  const claude = JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8'));
  const codex = JSON.parse(readFileSync(join(home, '.codex/hooks.json'), 'utf8'));
  assert.equal(claude.hooks.PreToolUse.length, 1);
  assert.equal(codex.hooks.PreToolUse.length, 1);
  const claudeCommand: string = claude.hooks.PreToolUse[0].hooks[0].command;
  assert.ok(claudeCommand.endsWith(' hook claude'), claudeCommand);
  assert.notEqual(claudeCommand, 'svega hook claude');
  assert.ok(claudeCommand.startsWith('/') || claudeCommand.startsWith("'/"), claudeCommand);

  const custom = await invoke('init', '--svega-bin', '/opt/custom bin/svega', ...options);
  assert.equal(custom.code, 0, custom.stderr);
  const third = await invoke('init', ...options);
  assert.equal(third.code, 0, third.stderr);
  const claudeAfter = JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8'));
  assert.equal(claudeAfter.hooks.PreToolUse.length, 1);
  assert.equal(claudeAfter.hooks.PreToolUse[0].hooks[0].command, claudeCommand);

  const doctor = await invoke('doctor', ...options);
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.match(doctor.stdout, /"id": "harnesses",\s+"status": "ok"/);
});

test('mission prepare --worktree binds to an orchestrator worktree and preserves it on finalize', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const external = join(root, 'managed-worktree');
  git('worktree', 'add', '-b', 'feat/managed', external, 'HEAD');
  t.after(() => {
    try { git('worktree', 'remove', '--force', '--', external); } catch {}
    try { git('branch', '-D', '--', 'feat/managed'); } catch {}
  });
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Update readme', '--worktree', external, ...options);
  assert.equal(prepared.code, 0, prepared.stderr);
  const run = JSON.parse(prepared.stdout);
  assert.equal(run.executionMode, 'orchestrator-native');
  assert.equal(run.jobs[0].worktreeOwnership, 'external');
  assert.equal(run.jobs[0].branchName, 'feat/managed');

  const badRun = await invoke('mission', 'run', '--prompt', 'Disallow', '--worktree', external, ...options);
  assert.equal(badRun.code, 1);
  assert.match(badRun.stderr, /--worktree is only supported with job-run prepare/);

  const finalized = await invoke('mission', 'finalize', run.runId, run.jobs[0].jobId,
    '--verdict', 'reject', '--summary', 'Keep external worktree', ...options);
  assert.equal(finalized.code, 0, finalized.stderr);
  assert.match(finalized.stdout, /"branchRetained": true/);
  assert.equal(git('branch', '--list', 'feat/managed').toString().trim(), '+ feat/managed');
});

test('check reports SKIP, Check setup Built-in checks only, Not gated, UI advisories, and Next on pack-less repos without tsconfig', async (t) => {
  const { cwd, home, git } = fixture(t);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'bare-node',
    devDependencies: { typescript: '^5.8.0' },
    scripts: { lint: 'eslint .', test: 'node --test' },
  }));
  writeFileSync(join(cwd, 'index.ts'), 'export const value = 1;\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'initial');
  writeFileSync(join(cwd, 'styles.css'), 'body { color: red; }\n');

  const text = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(text.code, 0, text.stderr);
  assert.doesNotMatch(text.stdout, /^\s+tsc PASS/m);
  assert.match(text.stdout, /tsc SKIP — no tsconfig\.json or jsconfig\.json/);
  assert.match(text.stdout, /Check setup\s+Built-in checks only/);
  assert.match(text.stdout, /Not gated: .*npm run lint/);
  assert.match(text.stdout, /Advisory: UI files changed \(styles\.css\); run svega test-ui to capture visual evidence/);
  assert.match(text.stdout, /Next: svega pack generate/);

  const json = await invoke('check', '--cwd', cwd, '--home', home, '--json');
  assert.equal(json.code, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.status, 'pass');
  assert.equal(parsed.readiness.level, 'built-in-only');
  assert.equal(parsed.checks.find((c: { tool: string }) => c.tool === 'tsc')?.status, 'skip');
  assert.equal(parsed.advisories.length, 1);

  const ctx = await invoke('context', '--cwd', cwd, '--home', home, '--json');
  assert.equal(ctx.code, 0, ctx.stderr);
  const ctxParsed = JSON.parse(ctx.stdout);
  assert.equal(ctxParsed.readiness.level, 'built-in-only');
  assert.ok(typeof ctxParsed.readiness.next === 'string' && ctxParsed.readiness.next.length > 0);
  assert.ok(typeof ctxParsed.execution.spawn === 'string' && ctxParsed.execution.spawn.length > 0);
});

test('generic stack check runs node --check on changed JS files and skips when none changed', async (t) => {
  const { cwd, home } = fixture(t);
  const clean = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(clean.code, 0, clean.stderr);
  assert.match(clean.stdout, /js-syntax SKIP — no changed JS files to syntax-check/);

  writeFileSync(join(cwd, 'broken.js'), 'const x = (;\n');
  const failed = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /js-syntax FAIL/);
  assert.match(failed.stdout, /broken\.js:1/);
});

test('pack init defaults to packs/, requires and infers project match.repos, and pack add --trust trusts immediately', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  git('remote', 'add', 'origin', 'git@github.com:acme/widget.git');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'widget',
    devDependencies: { typescript: '^5.8.0' },
    scripts: { lint: 'echo ok', test: 'echo ok' },
  }));
  writeFileSync(join(cwd, 'tsconfig.json'), JSON.stringify({ files: ['index.ts'] }));
  writeFileSync(join(cwd, 'index.ts'), 'export const n = 1;\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'init');

  const outside = join(root, 'outside');
  mkdirSync(outside);
  const missingRepo = await invoke('pack', 'init', 'proj', '--scope', 'project', '--cwd', outside, '--home', home);
  assert.equal(missingRepo.code, 1);
  assert.match(missingRepo.stderr, /--match-repo/);

  const teamInit = await invoke('pack', 'init', 'shared', '--scope', 'team', '--cwd', outside, '--home', home, '--json');
  assert.equal(teamInit.code, 0, teamInit.stderr);
  assert.equal(JSON.parse(teamInit.stdout).path, join(home, '.config', 'svega', 'packs', 'shared', 'svega-pack.json'));

  const projInit = await invoke('pack', 'init', 'acme-widget', '--scope', 'project', '--cwd', cwd, '--home', home);
  assert.equal(projInit.code, 0, projInit.stderr);
  assert.match(projInit.stdout, /Applies to: acme\/widget/);
  const packDir = join(home, '.config', 'svega', 'packs', 'acme-widget');
  const packPath = join(packDir, 'svega-pack.json');
  const manifest = JSON.parse(readFileSync(packPath, 'utf8'));
  assert.deepEqual(manifest.match, { repos: ['acme/widget'] });
  writeFileSync(packPath, JSON.stringify({
    ...manifest,
    checks: [{ id: 'lint', command: 'npm run lint' }],
    tests: { unit: { command: 'npm run test' } },
  }, null, 2));

  const added = await invoke('pack', 'add', packDir, '--trust', '--cwd', cwd, '--home', home);
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /and trusted source/);

  const gated = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(gated.code, 0, gated.stderr);
  assert.match(gated.stdout, /Check setup\s+Custom checks, tests or workflows configured/);
  assert.doesNotMatch(gated.stdout, /Not gated:/);
  assert.doesNotMatch(gated.stdout, /Next:/);

  const otherRepo = join(root, 'other-repo');
  mkdirSync(otherRepo);
  execFileSync('git', ['init', '-q'], { cwd: otherRepo });
  writeFileSync(join(otherRepo, 'README.md'), 'hi\n');
  execFileSync('git', ['add', '.'], { cwd: otherRepo });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'init'], { cwd: otherRepo });
  const otherExplain = await invoke('pack', 'explain', '--cwd', otherRepo, '--home', home);
  assert.equal(otherExplain.code, 0, otherExplain.stderr);
  assert.doesNotMatch(otherExplain.stdout, /acme-widget/);
});

test('untrusted pack check prints actionable Run: fix and trust status reports blocked packs', async (t) => {
  const { cwd, home, root } = fixture(t);
  const packDir = join(root, 'untrusted-pack');
  mkdirSync(packDir);
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'team-gate', name: 'Team Gate', scope: 'team',
    checks: [{ id: 'smoke', command: 'exit 0' }],
  }));
  assert.equal((await invoke('pack', 'add', packDir, '--cwd', cwd, '--home', home)).code, 0);

  const blocked = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /Run: svega trust add-source '/);

  const statusBefore = await invoke('trust', 'status', '--cwd', cwd, '--home', home);
  assert.equal(statusBefore.code, 0, statusBefore.stderr);
  assert.match(statusBefore.stdout, /Pack trust — 1 pack blocked/);
  assert.match(statusBefore.stdout, /Run: svega trust add-source '/);

  const trustAdded = await invoke('trust', 'add-source', packDir, '--cwd', cwd, '--home', home);
  assert.equal(trustAdded.code, 0, trustAdded.stderr);
  assert.match(trustAdded.stdout, /Pack trust — 1 applied pack trusted/);

  const unblocked = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(unblocked.code, 0, unblocked.stderr);
});

test('mission prepare requires distinct verifier by default and injects worker.md prompts', async (t) => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(home, '.claude'));
  const rejected = await invoke('mission', 'prepare', '--prompt', 'Do work', '--cwd', cwd, '--home', home, '--json');
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /--allow-same-verifier/);

  const allowed = await invoke('mission', 'prepare', '--prompt', 'Do work', '--allow-same-verifier', '--cwd', cwd, '--home', home, '--json');
  assert.equal(allowed.code, 0, allowed.stderr);

  mkdirSync(join(home, '.codex'));
  const distinct = await invoke('mission', 'prepare', '--prompt', 'Do work', '--cwd', cwd, '--home', home, '--json');
  assert.equal(distinct.code, 0, distinct.stderr);
  const run = JSON.parse(distinct.stdout);
  const builderFirstLine = String(run.jobs[0].builderPrompt).split('\n')[0];
  const verifierFirstLine = String(run.jobs[0].verifierPrompt).split('\n')[0];
  assert.ok(builderFirstLine?.startsWith('Read ') && builderFirstLine.endsWith('worker.md before anything else. You are the builder.'));
  assert.ok(verifierFirstLine?.startsWith('Read ') && verifierFirstLine.endsWith('worker.md before anything else. You are the verifier.'));
  assert.match(String(run.jobs[0].verifierPrompt), /command, expected, observed/);
});

test('grouped help, help --all, bare svega, status, doctor pack warn, and init Next line', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);

  const primaryHelp = await invoke('--help', '--cwd', outside, '--home', home);
  assert.equal(primaryHelp.code, 0, primaryHelp.stderr);
  const primaryVerbs = primaryHelp.stdout.split('\n').filter((line) => /^  [a-z]/.test(line));
  assert.equal(primaryVerbs.length, 7);

  const bareOutside = await invoke('--cwd', outside, '--home', home);
  assert.equal(bareOutside.code, 0, bareOutside.stderr);
  assert.equal(bareOutside.stdout, primaryHelp.stdout);

  const allHelpJson = await invoke('help', '--all', '--json', '--cwd', outside, '--home', home);
  assert.equal(allHelpJson.code, 0, allHelpJson.stderr);
  const helpData = JSON.parse(allHelpJson.stdout);
  assert.deepEqual(helpData.primary, ['init', 'doctor', 'status', 'check', 'pack', 'trust', 'task']);
  const commandNames = (helpData.commands as { name: string }[]).map(({ name }) => name);
  assert.equal(commandNames.length - 1, 33);
  assert.ok(commandNames.includes('audit-architecture'));
  const architectureHelp = (helpData.commands as { name: string; group: string; usage: string }[])
    .find(({ name }) => name === 'audit-architecture');
  assert.equal(architectureHelp?.group, 'checks');
  assert.equal(architectureHelp?.usage, '--policy <json-file> --base <rev> [--head <rev>]');

  const allHelpText = await invoke('help', '--all', '--cwd', outside, '--home', home);
  assert.equal(allHelpText.code, 0, allHelpText.stderr);
  for (const heading of ['Setup', 'Repository', 'Checks', 'Tasks', 'Automation', 'Advanced']) {
    assert.ok(allHelpText.stdout.includes(`\n${heading}\n`), `help --all missing group heading ${heading}`);
  }
  for (const retiredHeading of ['Start', 'Gate', 'Work', 'Plumbing']) {
    assert.ok(!allHelpText.stdout.includes(`\n${retiredHeading}\n`), `help --all must not contain ${retiredHeading}`);
  }
  assert.ok(!allHelpText.stdout.toLowerCase().includes('ketchup'));
  for (const cmd of helpData.commands as { name: string }[]) {
    assert.ok(allHelpText.stdout.includes(`  ${cmd.name}`), `help --all missing ${cmd.name}`);
  }

  const helpCheck = await invoke('help', 'check', '--cwd', outside, '--home', home);
  const checkHelp = await invoke('check', '--help', '--cwd', outside, '--home', home);
  assert.equal(helpCheck.stdout, checkHelp.stdout);

  const unknown = await invoke('does-not-exist', '--cwd', outside, '--home', home);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Run: svega help --all/);

  const bareInside = await invoke('--cwd', cwd, '--home', home);
  assert.equal(bareInside.code, 0, bareInside.stderr);
  assert.match(bareInside.stdout, /^Vega · /);
  assert.match(bareInside.stdout, /Check setup\s+Built-in checks only/);
  assert.match(bareInside.stdout, /Open   none/);
  assert.match(bareInside.stdout, /Next   svega pack generate/);
  assert.equal(git('status', '--porcelain').toString().trim(), '');

  const doctor = await invoke('doctor', '--cwd', cwd, '--home', home, '--json');
  assert.equal(doctor.code, 0, doctor.stderr);
  const doctorData = JSON.parse(doctor.stdout);
  const packsCheck = doctorData.checks.find((c: { id: string }) => c.id === 'packs');
  assert.equal(packsCheck?.status, 'warn');
  assert.match(String(packsCheck?.message), /svega pack generate/);

  mkdirSync(join(home, '.claude'));
  const initRes = await invoke('init', '--cwd', cwd, '--home', home);
  assert.equal(initRes.code, 0, initRes.stderr);
  assert.match(initRes.stdout, /Next: open this repository in claude and type \/svega/);
});

test('pack add --trust refuses remote URLs and in-repo pack paths before resolving', async (t) => {
  const { cwd, home } = fixture(t);
  const remote = await invoke('pack', 'add', 'https://example.com/evil-pack.json', '--trust', '--cwd', cwd, '--home', home);
  assert.equal(remote.code, 1);
  assert.match(remote.stderr, /--trust applies only to local directory or archive packs/);

  const gitRemote = await invoke('pack', 'add', 'git+https://github.com/example/pack.git', '--trust', '--cwd', cwd, '--home', home);
  assert.equal(gitRemote.code, 1);
  assert.match(gitRemote.stderr, /--trust applies only to local directory or archive packs/);

  const inRepoDir = join(cwd, 'local-pack');
  mkdirSync(inRepoDir);
  writeFileSync(join(inRepoDir, 'svega-pack.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'in-repo-pack',
    scope: 'team',
    name: 'In Repo',
  }));
  const inRepoRelative = await invoke('pack', 'add', './local-pack', '--trust', '--cwd', cwd, '--home', home);
  assert.equal(inRepoRelative.code, 1);
  assert.match(inRepoRelative.stderr, /--trust applies only to local external packs outside the repository/);

  const inRepoAbsolute = await invoke('pack', 'add', inRepoDir, '--trust', '--cwd', cwd, '--home', home);
  assert.equal(inRepoAbsolute.code, 1);
  assert.match(inRepoAbsolute.stderr, /--trust applies only to local external packs outside the repository/);
});

function snapshotTree(dir: string): readonly string[] {
  if (!existsSync(dir)) return [];
  const entries: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stat = lstatSync(full);
      entries.push(`${rel}:${stat.isDirectory() ? 'd' : 'f'}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
      if (entry.isDirectory()) walk(full, rel);
    }
  };
  walk(dir, '');
  return entries;
}

test('pack bootstrap preview writes nothing and executes no repository scripts', async (t) => {
  const { cwd, home, git } = fixture(t);
  const sentinel = join(cwd, 'SENTINEL');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'trap-repo',
    scripts: {
      lint: `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran')"`,
      test: `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran')"`,
    },
  }));
  writeFileSync(join(cwd, 'AGENTS.md'), 'Never run `rm -rf build/`.\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Add scripts');
  git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git');

  const beforeRepo = snapshotTree(cwd);
  const beforeHome = snapshotTree(home);

  const previewText = await invoke('pack', 'bootstrap', '--cwd', cwd, '--home', home);
  assert.equal(previewText.code, 0, previewText.stderr);
  assert.match(previewText.stdout, /Proposed project pack acme-widgets for acme\/widgets/);
  assert.match(previewText.stdout, /Will run on `svega check` once applied/);
  assert.match(previewText.stdout, /next: svega pack generate --apply/);

  const previewJson = await invoke('pack', 'bootstrap', '--cwd', cwd, '--home', home, '--json');
  assert.equal(previewJson.code, 0, previewJson.stderr);
  const parsed = JSON.parse(previewJson.stdout);
  assert.equal(parsed.proposal.packId, 'acme-widgets');
  assert.deepEqual(parsed.manifest.match.repos, ['acme/widgets']);
  assert.equal(parsed.proposal.instructionCandidates.length, 1);
  assert.equal(parsed.manifest.guard?.blockedCommands, undefined);

  assert.equal(existsSync(sentinel), false);
  assert.deepEqual(snapshotTree(cwd), beforeRepo);
  assert.deepEqual(snapshotTree(home), beforeHome);
  assert.equal(git('status', '--porcelain').toString().trim(), '');
});

test('pack bootstrap --apply moves bare to bootstrapped, pins, trusts, seeds baseline, does not leak, and stays idempotent', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  const lintStateFile = join(root, 'lint-exit-code');
  const lintScript = join(root, 'run-lint.cjs');
  writeFileSync(lintStateFile, '0');
  writeFileSync(lintScript, `process.exit(Number(require('node:fs').readFileSync(${JSON.stringify(lintStateFile)}, 'utf8')));\n`);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'widgets',
    scripts: {
      lint: `"${process.execPath}" "${lintScript}"`,
      test: `"${process.execPath}" -e "process.exit(0)"`,
    },
  }));
  writeFileSync(join(cwd, 'AGENTS.md'), 'Never run `rm -rf build/`.\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Add scripts');
  git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git');

  const beforeCtx = JSON.parse((await invoke('context', '--cwd', cwd, '--home', home, '--json')).stdout);
  assert.equal(beforeCtx.readiness.level, 'built-in-only');

  const applied = await invoke('pack', 'bootstrap', '--apply', '--cwd', cwd, '--home', home, '--json');
  assert.equal(applied.code, 0, applied.stderr);
  const applyData = JSON.parse(applied.stdout);
  assert.equal(applyData.applied, true);
  assert.equal(applyData.packId, 'acme-widgets');
  assert.equal(applyData.baseline, 'seeded');
  assert.match(applyData.sha256, /^[a-f0-9]{64}$/);
  assert.equal(applyData.sha256, await computeDirectorySha256(applyData.packDir));

  const validateRes = await invoke('pack', 'validate', applyData.packDir, '--cwd', cwd, '--home', home);
  assert.equal(validateRes.code, 0, validateRes.stderr);

  const registry = JSON.parse(readFileSync(join(home, '.config/svega/packs.json'), 'utf8'));
  assert.equal(registry.packs[0]?.id, 'acme-widgets');
  assert.equal(registry.packs[0]?.sha256, applyData.sha256);

  const trust = JSON.parse(readFileSync(join(home, '.config/svega/trust.json'), 'utf8'));
  assert.ok(trust.trustedSources.includes(applyData.packDir));

  const afterCtx = JSON.parse((await invoke('context', '--cwd', cwd, '--home', home, '--json')).stdout);
  assert.equal(afterCtx.readiness.level, 'custom-configured');

  const checkPass = await invoke('check', '--cwd', cwd, '--home', home, '--json');
  assert.equal(checkPass.code, 0, checkPass.stderr);
  const checkPassData = JSON.parse(checkPass.stdout);
  assert.ok(checkPassData.checks.some((c: { command: string }) => c.command === 'npm run lint'));

  writeFileSync(lintStateFile, '1');
  const checkFail = await invoke('check', '--cwd', cwd, '--home', home, '--json');
  assert.equal(checkFail.code, 1);
  writeFileSync(lintStateFile, '0');

  const otherRepo = join(root, 'other-repo');
  mkdirSync(otherRepo);
  const otherGit = (...args: string[]) => execFileSync('git', args, { cwd: otherRepo, stdio: 'pipe' });
  otherGit('init', '-q');
  otherGit('remote', 'add', 'origin', 'https://github.com/other/unrelated.git');
  otherGit('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'Init');
  const otherExplain = JSON.parse((await invoke('pack', 'explain', '--cwd', otherRepo, '--home', home, '--json')).stdout);
  assert.equal(otherExplain.packs.some((p: { id: string }) => p.id === 'acme-widgets'), false);

  const manifestPath = join(applyData.packDir, 'svega-pack.json');
  const firstManifestBytes = readFileSync(manifestPath);
  const firstRegistryBytes = readFileSync(join(home, '.config/svega/packs.json'));

  const secondApply = await invoke('pack', 'bootstrap', '--apply', '--cwd', cwd, '--home', home);
  assert.equal(secondApply.code, 0, secondApply.stderr);
  assert.match(secondApply.stdout, /Nothing to add\./);
  assert.deepEqual(readFileSync(manifestPath), firstManifestBytes);
  assert.deepEqual(readFileSync(join(home, '.config/svega/packs.json')), firstRegistryBytes);

  const edited = JSON.parse(firstManifestBytes.toString('utf8'));
  edited.checks[0].command = 'node -e "process.exit(0)"';
  delete edited.tests.unit;
  writeFileSync(manifestPath, JSON.stringify(edited, null, 2) + '\n');

  const thirdApply = await invoke('pack', 'bootstrap', '--apply', '--no-baseline', '--cwd', cwd, '--home', home, '--json');
  assert.equal(thirdApply.code, 0, thirdApply.stderr);
  const afterThird = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(afterThird.checks[0].command, 'node -e "process.exit(0)"');
  assert.equal(afterThird.tests?.unit, undefined);

  const restored = await invoke('pack', 'bootstrap', '--apply', '--no-baseline', '--include', 'test:unit', '--cwd', cwd, '--home', home, '--json');
  assert.equal(restored.code, 0, restored.stderr);
  const afterRestore = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(afterRestore.checks[0].command, 'node -e "process.exit(0)"');
  assert.equal(afterRestore.tests?.unit?.command, 'npm test');
});

test('pack bootstrap --apply rolls back cleanly when trust.json is unwritable', async (t) => {
  const { cwd, home, git } = fixture(t);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'rollback-repo',
    scripts: { lint: 'node -e "process.exit(0)"' },
  }));
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Add scripts');
  git('remote', 'add', 'origin', 'https://github.com/acme/rollback.git');

  const configDir = join(home, '.config/svega');
  mkdirSync(configDir, { recursive: true });
  const packsPath = join(configDir, 'packs.json');
  const trustPath = join(configDir, 'trust.json');
  const initialPacks = JSON.stringify({ version: 1, packs: [] }, null, 2) + '\n';
  writeFileSync(packsPath, initialPacks);
  writeFileSync(trustPath, JSON.stringify({ version: 1, repos: {}, trustedSources: [] }, null, 2) + '\n');
  chmodSync(trustPath, 0o444);
  t.after(() => { if (existsSync(trustPath)) chmodSync(trustPath, 0o600); });

  const failed = await invoke('pack', 'bootstrap', '--apply', '--no-baseline', '--cwd', cwd, '--home', home);
  assert.equal(failed.code, 1);
  assert.equal(readFileSync(packsPath, 'utf8'), initialPacks);
  assert.equal(existsSync(join(configDir, 'packs', 'acme-rollback')), false);
});

test('pack promote produces team and org bundles without mutating source pack or config', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'widgets',
    scripts: { lint: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' },
  }));
  mkdirSync(join(cwd, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(cwd, '.github', 'workflows', 'ci.yml'), 'jobs:\n  ci:\n    steps:\n      - run: npm run lint\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Add scripts');
  git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git');

  const applyRes = await invoke('pack', 'bootstrap', '--apply', '--no-baseline', '--cwd', cwd, '--home', home, '--json');
  assert.equal(applyRes.code, 0, applyRes.stderr);
  const { packDir } = JSON.parse(applyRes.stdout);

  const manifestBefore = readFileSync(join(packDir, 'svega-pack.json'));
  const registryBefore = readFileSync(join(home, '.config/svega/packs.json'));
  const trustBefore = readFileSync(join(home, '.config/svega/trust.json'));

  const teamOut = join(root, 'acme-widgets-team.tgz');
  const teamPromote = await invoke('pack', 'promote', 'acme-widgets', '--to', 'team', '--out', teamOut, '--cwd', cwd, '--home', home);
  assert.equal(teamPromote.code, 0, teamPromote.stderr);
  const hashMatch = /sha256:\s+([a-f0-9]{64})/.exec(teamPromote.stdout);
  assert.ok(hashMatch?.[1] !== undefined);
  const teamHash = hashMatch[1];
  assert.equal(readFileSync(`${teamOut}.sha256`, 'utf8').trim(), teamHash);

  const cleanHome = join(root, 'teammate-home');
  mkdirSync(cleanHome);
  const addRes = await invoke('pack', 'add', teamOut, '--sha256', teamHash, '--scope', 'team', '--cwd', cwd, '--home', cleanHome);
  assert.equal(addRes.code, 0, addRes.stderr);
  const trustRes = await invoke('trust', 'add-source', teamOut, '--cwd', cwd, '--home', cleanHome);
  assert.equal(trustRes.code, 0, trustRes.stderr);
  const matchExplain = JSON.parse((await invoke('pack', 'explain', '--cwd', cwd, '--home', cleanHome, '--json')).stdout);
  assert.ok(matchExplain.packs.some((p: { id: string; scope: string }) => p.id === 'acme-widgets-team' && p.scope === 'team'));

  const nonMatchingRepo = join(root, 'other-org-repo');
  mkdirSync(nonMatchingRepo);
  const og = (...args: string[]) => execFileSync('git', args, { cwd: nonMatchingRepo, stdio: 'pipe' });
  og('init', '-q');
  og('remote', 'add', 'origin', 'https://github.com/other/repo.git');
  og('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'Init');
  const nonMatchExplain = JSON.parse((await invoke('pack', 'explain', '--cwd', nonMatchingRepo, '--home', cleanHome, '--json')).stdout);
  assert.equal(nonMatchExplain.packs.some((p: { id: string }) => p.id === 'acme-widgets-team'), false);

  const orgOutDir = join(root, 'org-pack');
  const orgPromote = await invoke('pack', 'promote', 'acme-widgets', '--to', 'org', '--out', orgOutDir, '--cwd', cwd, '--home', home);
  assert.equal(orgPromote.code, 0, orgPromote.stderr);
  assert.match(orgPromote.stdout, /Left in the project pack: checks, tests/);
  const orgManifest = JSON.parse(readFileSync(join(orgOutDir, 'svega-pack.json'), 'utf8'));
  assert.deepEqual(orgManifest.match, { orgs: ['acme'] });
  assert.equal(orgManifest.checks, undefined);
  assert.equal(orgManifest.tests, undefined);

  assert.deepEqual(readFileSync(join(packDir, 'svega-pack.json')), manifestBefore);
  assert.deepEqual(readFileSync(join(home, '.config/svega/packs.json')), registryBefore);
  assert.deepEqual(readFileSync(join(home, '.config/svega/trust.json')), trustBefore);
});

test('pack add-rule appends canonical filePatternChecks, auto-repins SHA-256, and blocks diffs without Repository Trust', async (t) => {
  const { cwd, home, git } = fixture(t);
  writeFileSync(join(cwd, 'app.js'), 'export const ok = 1;\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Initial JS');
  git('remote', 'add', 'origin', 'https://github.com/acme/web.git');

  const packDir = join(home, '.config/svega/packs/acme-web');
  const initRes = await invoke('pack', 'init', 'acme-web', '--scope', 'project', '--cwd', cwd, '--home', home);
  assert.equal(initRes.code, 0, initRes.stderr);
  const addPackRes = await invoke('pack', 'add', packDir, '--cwd', cwd, '--home', home);
  assert.equal(addPackRes.code, 0, addPackRes.stderr);

  const addRuleRes = await invoke(
    'pack', 'add-rule', 'acme-web',
    '--id', 'no-urlsearchparams',
    '--pattern', 'URLSearchParams',
    '--files', '*.js',
    '--reason', 'Encodes spaces as +',
    '--fix', 'Use encodeURIComponent instead.',
    '--cwd', cwd, '--home', home, '--json',
  );
  assert.equal(addRuleRes.code, 0, addRuleRes.stderr);
  const ruleData = JSON.parse(addRuleRes.stdout);
  assert.equal(ruleData.sha256, await computeDirectorySha256(packDir));
  const writtenManifest = JSON.parse(readFileSync(join(packDir, 'svega-pack.json'), 'utf8'));
  assert.equal(writtenManifest.filePatternChecks?.[0]?.id, 'no-urlsearchparams');
  assert.equal(writtenManifest.guard?.patternChecks, undefined);

  const ctx = JSON.parse((await invoke('context', '--cwd', cwd, '--home', home, '--json')).stdout);
  assert.equal(ctx.readiness.level, 'custom-configured');
  assert.ok(ctx.readiness.gate.effective.includes('pattern:no-urlsearchparams'));

  writeFileSync(join(cwd, 'app.js'), 'export const ok = 1;\nexport const q = new URLSearchParams("a=b");\n');
  const blocked = await invoke('check', '--cwd', cwd, '--home', home, '--json');
  assert.equal(blocked.code, 1, blocked.stdout);
  const checkData = JSON.parse(blocked.stdout);
  const patternCheck = checkData.checks.find((c: { tool: string }) => c.tool === 'pattern');
  assert.equal(patternCheck?.status, 'fail');
  assert.equal(patternCheck?.blocking[0]?.ruleId, 'no-urlsearchparams');
  assert.equal(patternCheck?.blocking[0]?.line, 2);

  const dupRule = await invoke(
    'pack', 'add-rule', 'acme-web',
    '--id', 'no-urlsearchparams',
    '--pattern', 'URLSearchParams',
    '--message', 'Duplicate',
    '--cwd', cwd, '--home', home,
  );
  assert.equal(dupRule.code, 1);
  assert.match(dupRule.stderr, /already exists/);
});

test('PreToolUse landing guard blocks unverified merges and pushes, allows verified patches, catches evasions, and fails closed', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  git('checkout', '-q', '-B', 'main');
  git('remote', 'add', 'origin', 'https://github.com/acme/demo.git');
  writeFileSync(join(cwd, 'index.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'base');
  const mainSha = git('rev-parse', 'HEAD').toString().trim();
  git('update-ref', 'refs/remotes/origin/main', mainSha);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');

  git('checkout', '-q', '-b', 'feat/landing');
  writeFileSync(join(cwd, 'feature.ts'), 'export const b = 2;\n');
  git('add', 'feature.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'add feature');
  const featureSha = git('rev-parse', 'HEAD').toString().trim();

  const packDir = join(root, 'org-landing-pack');
  mkdirSync(packDir);
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'org-landing',
    name: 'Org Landing',
    scope: 'org',
    guard: { requirePassingReview: { enabled: true, enforce: 'locked', branches: ['main', 'release/*'] } },
  }));

  const addPack = await invoke('pack', 'add', packDir, '--cwd', cwd, '--home', home);
  assert.equal(addPack.code, 0, addPack.stderr);

  const fakeBin = join(root, 'fake-bin');
  mkdirSync(fakeBin);
  const fakeGh = join(fakeBin, 'gh');
  writeFileSync(fakeGh, `#!/bin/sh
echo '{"number":41,"headRefName":"feat/landing","baseRefName":"main","headRefOid":"${featureSha}"}'
`, { mode: 0o755 });

  const envWithFakeGh: NodeJS.ProcessEnv = {
    PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
    HOME: home,
  };

  async function runHook(harness: string, command: string, extraEnv: NodeJS.ProcessEnv = envWithFakeGh) {
    const payload = harness === 'cursor'
      ? JSON.stringify({ hook_event_name: 'beforeShellExecution', command, workspace_roots: [cwd] })
      : harness === 'gemini'
        ? JSON.stringify({ tool_name: 'run_shell_command', tool_input: { command }, cwd })
        : JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd });
    let stdout = '';
    let stderr = '';
    const code = await runCli(['hook', harness, '--cwd', cwd, '--home', home], {
      cwd,
      env: extraEnv,
      stdin: (async function* () { yield payload; })(),
      stdout: (data) => { stdout += data; },
      stderr: (data) => { stderr += data; },
    });
    return { code, stdout, stderr };
  }

  const unverified = await runHook('claude', 'gh pr merge 41');
  assert.equal(unverified.code, 2);
  assert.match(unverified.stderr, /landing\/required/);
  assert.match(unverified.stderr, /svega pr check-merge --pr 41/);

  const cursorDenied = await runHook('cursor', 'gh pr merge 41');
  assert.equal(cursorDenied.code, 2);
  assert.equal(JSON.parse(cursorDenied.stdout).permission, 'deny');

  const geminiDenied = await runHook('gemini', 'gh pr merge 41');
  assert.equal(geminiDenied.code, 2);
  assert.equal(JSON.parse(geminiDenied.stdout).decision, 'deny');

  const codexDenied = await runHook('codex', 'gh pr merge 41');
  assert.equal(codexDenied.code, 2);
  assert.equal(codexDenied.stdout, '');
  assert.match(codexDenied.stderr, /landing\/required/);

  const workAdd = await invoke(
    'work', 'add', 'Land feature', '--change', '--branch', 'feat/landing', '--worktree', cwd,
    '--base', 'origin/main', '--cwd', cwd, '--home', home, '--json',
  );
  assert.equal(workAdd.code, 0, workAdd.stderr);
  const workId: string = JSON.parse(workAdd.stdout).item.id;

  const withWork = await runHook('claude', 'gh pr merge 41');
  assert.equal(withWork.code, 2);
  assert.match(withWork.stderr, new RegExp(`svega task check-merge ${workId}`));

  for (const evasion of [
    'sudo gh pr merge 41',
    'sh -c "gh pr merge 41"',
    'true && gh pr merge 41',
    'gh -R acme/demo pr merge 41',
    'gh api repos/acme/demo/pulls/41/merge -X PUT',
  ]) {
    const res = await runHook('claude', evasion);
    assert.equal(res.code, 2, `Expected evasion to block: ${evasion}`);
    assert.match(res.stderr, /landing\/required/);
  }

  assert.equal((await runHook('claude', `svega work land ${workId} --merge`)).code, 0);
  assert.equal((await runHook('claude', 'git push origin HEAD:main')).code, 2);
  assert.equal((await runHook('claude', 'git push origin feat/landing')).code, 0);
  assert.equal((await runHook('claude', 'git push origin v1.2.0')).code, 0);

  const rec = await invoke(
    'verdict', 'record', '--pr', '41', '--owner', 'builder-1', '--verifier', 'verifier-1',
    '--decision', 'pass', '--summary', 'verified', '--evidence', 'live check passed',
    '--base', 'origin/main', '--head', 'HEAD', '--cwd', cwd, '--home', home,
  );
  assert.equal(rec.code, 0, rec.stderr);

  const verifiedMerge = await runHook('claude', 'gh pr merge 41');
  assert.equal(verifiedMerge.code, 0, verifiedMerge.stderr);

  const verifiedPush = await runHook('claude', 'git push origin HEAD:main');
  assert.equal(verifiedPush.code, 0, verifiedPush.stderr);

  writeFileSync(join(cwd, 'feature.ts'), 'export const b = 3;\n');
  git('add', 'feature.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'unverified edit');
  const movedSha = git('rev-parse', 'HEAD').toString().trim();
  writeFileSync(fakeGh, `#!/bin/sh
echo '{"number":41,"headRefName":"feat/landing","baseRefName":"main","headRefOid":"${movedSha}"}'
`, { mode: 0o755 });

  const afterMove = await runHook('claude', 'gh pr merge 41');
  assert.equal(afterMove.code, 2);
  assert.match(afterMove.stderr, /landing\/required/);

  const cacheRoot = join(home, '.cache', 'svega', 'repos');
  const repoDir = readdirSync(cacheRoot)[0];
  assert.ok(repoDir !== undefined);
  writeFileSync(join(cacheRoot, repoDir, 'evidence', 'verdicts.json'), '{not valid json');

  const corrupt = await runHook('claude', 'gh pr merge 41');
  assert.equal(corrupt.code, 2);
  assert.match(corrupt.stderr, /Could not verify review evidence/);
});

test('hook session-start reminds only in built-in-only repos, respects SVEGA_SESSION_REMINDER and SVEGA_SESSION_NUDGE, never writes, and init --dry-run plans SessionStart', async (t) => {
  const { cwd, home, root } = fixture(t);
  const cacheDir = join(root, 'isolated-cache');
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, SVEGA_CACHE_DIR: cacheDir };

  async function runSessionStart(harness: string, targetCwd: string, payload = '{}', extraEnv: NodeJS.ProcessEnv = env) {
    let stdout = '';
    let stderr = '';
    const code = await runCli(['hook', 'session-start', harness, '--cwd', targetCwd, '--home', home], {
      cwd: targetCwd,
      env: extraEnv,
      stdin: (async function* () { yield payload; })(),
      stdout: (data) => { stdout += data; },
      stderr: (data) => { stderr += data; },
    });
    return { code, stdout, stderr };
  }

  const bareClaude = await runSessionStart('claude', cwd);
  assert.equal(bareClaude.code, 0);
  assert.equal(bareClaude.stderr, '');
  const expectedLine = 'Vega uses built-in checks here. Run /svega set up to add project checks.';
  assert.deepEqual(JSON.parse(bareClaude.stdout), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: expectedLine },
  });

  const bareGemini = await runSessionStart('gemini', cwd);
  assert.equal(bareGemini.code, 0);
  assert.equal(bareGemini.stderr, '');
  assert.deepEqual(JSON.parse(bareGemini.stdout), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: expectedLine },
    systemMessage: expectedLine,
  });

  assert.equal(existsSync(cacheDir), false);
  assert.equal(existsSync(join(home, '.config')), false);

  const disabledViaReminder = await runSessionStart('claude', cwd, '{}', { ...env, SVEGA_SESSION_REMINDER: 'off' });
  assert.equal(disabledViaReminder.code, 0);
  assert.equal(disabledViaReminder.stdout, '');
  assert.equal(disabledViaReminder.stderr, '');

  const disabledViaNudge = await runSessionStart('claude', cwd, '{}', { ...env, SVEGA_SESSION_NUDGE: 'off' });
  assert.equal(disabledViaNudge.code, 0);
  assert.equal(disabledViaNudge.stdout, '');
  assert.equal(disabledViaNudge.stderr, '');

  const nonRepo = join(root, 'plain-dir');
  mkdirSync(nonRepo);
  const outsideClaude = await runSessionStart('claude', nonRepo);
  assert.equal(outsideClaude.code, 0);
  assert.equal(outsideClaude.stdout, '');
  assert.equal(outsideClaude.stderr, '');

  const outsideGemini = await runSessionStart('gemini', nonRepo);
  assert.equal(outsideGemini.code, 0);
  assert.equal(outsideGemini.stdout.trim(), '{}');
  assert.equal(outsideGemini.stderr, '');

  const packDir = join(root, 'boot-pack');
  mkdirSync(packDir);
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'boot-pack',
    name: 'Boot Pack',
    scope: 'project',
    match: { repos: [basename(cwd)] },
    filePatternChecks: [{ id: 'no-todo', pattern: 'FIXME_NOW', reason: 'Fix before merge' }],
  }));
  assert.equal((await invoke('pack', 'add', packDir, '--cwd', cwd, '--home', home)).code, 0);

  const configBefore = readdirSync(join(home, '.config', 'svega')).sort();
  const bootedClaude = await runSessionStart('claude', cwd);
  assert.equal(bootedClaude.code, 0);
  assert.equal(bootedClaude.stdout, '');
  assert.equal(bootedClaude.stderr, '');

  const bootedGemini = await runSessionStart('gemini', cwd);
  assert.equal(bootedGemini.code, 0);
  assert.equal(bootedGemini.stdout.trim(), '{}');
  assert.equal(bootedGemini.stderr, '');
  assert.deepEqual(readdirSync(join(home, '.config', 'svega')).sort(), configBefore);
  assert.equal(existsSync(cacheDir), false);

  writeFileSync(join(home, '.config', 'svega', 'packs.json'), '{corrupt');
  const corruptRes = await runSessionStart('claude', cwd);
  assert.equal(corruptRes.code, 0);
  assert.equal(corruptRes.stdout, '');
  assert.equal(corruptRes.stderr, '');

  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  mkdirSync(join(home, '.gemini'));
  const dryInit = await invoke('init', '--cwd', cwd, '--home', home, '--dry-run', '--json');
  assert.equal(dryInit.code, 0, dryInit.stderr);
  const dryData = JSON.parse(dryInit.stdout);
  assert.ok(dryData.hookEvents.claude.includes('SessionStart'));
  assert.ok(dryData.hookEvents.codex.includes('SessionStart'));
  assert.ok(dryData.hookEvents.gemini.includes('SessionStart'));
});

test('release-audit.mjs rejects a fixture tarball containing a home-directory path', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'svega-audit-fixture-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const pkgDir = join(scratch, 'package');
  mkdirSync(join(pkgDir, 'dist'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@sendatz/vega', version: '0.2.0' }));
  const leakedPath = '/' + ['Users', 'alice', 'private', 'repo'].join('/');
  writeFileSync(join(pkgDir, 'dist', 'leaked.js'), `export const path = ${JSON.stringify(leakedPath)};\n`);
  const tarball = join(scratch, 'bad.tgz');
  execFileSync('tar', ['-czf', tarball, '-C', scratch, 'package']);

  const result = spawnSync(process.execPath, ['scripts/release-audit.mjs', tarball], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /leak\/home-path-macos/);
});

test('init and pack bootstrap record version provenance, and upgrade migrates v0.1.0 -> v0.2.0 safely and idempotently', async (t) => {
  const { cwd, home, git } = fixture(t);
  git('remote', 'add', 'origin', 'https://github.com/acme/demo-cli.git');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: '@acme/demo-cli',
    version: '1.0.0',
    bin: { 'demo-cli': './bin/demo.js' },
    scripts: { test: 'node -e "process.exit(0)"' },
  }, null, 2) + '\n');
  mkdirSync(join(cwd, 'bin'), { recursive: true });
  writeFileSync(join(cwd, 'bin', 'demo.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  git('add', '.');
  git('-c', 'user.name=Svega', '-c', 'user.email=svega@example.test', 'commit', '-m', 'Add CLI package');

  mkdirSync(join(home, '.claude'));
  const initRes = await invoke('init', '--cwd', cwd, '--home', home);
  assert.equal(initRes.code, 0, initRes.stderr);
  const configPath = join(home, '.config', 'svega', 'config.json');
  const initialConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(initialConfig.lastInitVersion, cliVersion());

  const bootRes = await invoke('pack', 'bootstrap', '--apply', '--no-baseline', '--cwd', cwd, '--home', home);
  assert.equal(bootRes.code, 0, bootRes.stderr);
  const bootStatePath = join(home, '.config', 'svega', 'bootstrap', 'acme-demo-cli.json');
  const bootState = JSON.parse(readFileSync(bootStatePath, 'utf8'));
  assert.equal(bootState.bootstrapVersion, cliVersion());

  writeFileSync(configPath, JSON.stringify({ ...initialConfig, lastInitVersion: '0.1.0' }, null, 2) + '\n');
  const claudeSettingsPath = join(home, '.claude', 'settings.json');
  writeFileSync(claudeSettingsPath, JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'svega hook claude' }] }],
    },
  }, null, 2) + '\n');

  const packDir = join(home, '.config', 'svega', 'packs', 'acme-demo-cli');
  const packManifestPath = join(packDir, 'svega-pack.json');
  writeFileSync(packManifestPath, JSON.stringify({
    version: 1,
    id: 'acme-demo-cli',
    name: 'Acme Demo CLI',
    scope: 'project',
    guard: {
      patternChecks: [{ id: 'custom-manual-rule', pattern: 'FORBIDDEN_TOKEN', reason: 'Manual edit to preserve' }],
    },
    tests: {
      unit: { command: 'npm test -- --custom-manual-flag' },
    },
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'sync', '--force', '--cwd', cwd, '--home', home)).code, 0);
  writeFileSync(bootStatePath, JSON.stringify({ version: 1, packId: 'acme-demo-cli', applied: {} }, null, 2) + '\n');

  const doctorRes = await invoke('doctor', '--cwd', cwd, '--home', home);
  assert.equal(doctorRes.code, 0, doctorRes.stderr);
  assert.match(doctorRes.stdout, /WARN upgrade .*svega upgrade/);

  const statusRes = await invoke('status', '--cwd', cwd, '--home', home);
  assert.equal(statusRes.code, 0, statusRes.stderr);
  assert.match(statusRes.stdout, /Upgrade\s+\d+ updates? available for v.*svega upgrade --apply/);
  const statusJson = await invoke('status', '--cwd', cwd, '--home', home, '--json');
  assert.equal(JSON.parse(statusJson.stdout).upgrade.upToDate, false);

  const beforePreviewHome = snapshotTree(home);
  const previewRes = await invoke('upgrade', '--cwd', cwd, '--home', home, '--json');
  assert.equal(previewRes.code, 0, previewRes.stderr);
  const plan = JSON.parse(previewRes.stdout);
  assert.equal(plan.upToDate, false);
  const codes = new Set((plan.findings as { code: string }[]).map((f) => f.code));
  assert.ok(codes.has('init-version-drift'));
  assert.ok(codes.has('harnesses-outdated'));
  assert.ok(codes.has('pack-missing-match'));
  assert.ok(codes.has('pack-bootstrap-drift'));
  assert.deepEqual(snapshotTree(home), beforePreviewHome);

  const trustPath = join(home, '.config', 'svega', 'trust.json');
  const trustBefore = readFileSync(trustPath, 'utf8');

  const applyRes = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home);
  assert.equal(applyRes.code, 0, applyRes.stderr);
  assert.equal(git('status', '--porcelain').toString().trim(), '');
  assert.equal(readFileSync(trustPath, 'utf8'), trustBefore);

  const updatedConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(updatedConfig.lastInitVersion, cliVersion());

  const updatedClaude = JSON.parse(readFileSync(claudeSettingsPath, 'utf8'));
  assert.ok(Array.isArray(updatedClaude.hooks.SessionStart));
  assert.ok(updatedClaude.hooks.SessionStart.some((entry: { hooks?: { command?: string }[] }) =>
    entry.hooks?.[0]?.command?.includes('hook session-start claude')));

  const updatedManifest = JSON.parse(readFileSync(packManifestPath, 'utf8'));
  assert.deepEqual(updatedManifest.match, { repos: ['acme/demo-cli'] });
  assert.equal(updatedManifest.tests.unit.command, 'npm test -- --custom-manual-flag');
  assert.equal(updatedManifest.filePatternChecks[0].id, 'custom-manual-rule');
  assert.equal(updatedManifest.guard, undefined);
  assert.ok(updatedManifest.verify?.targets?.some((s: { kind: string }) => s.kind === 'cli'));

  const updatedBootState = JSON.parse(readFileSync(bootStatePath, 'utf8'));
  assert.equal(updatedBootState.bootstrapVersion, cliVersion());

  const explainRes = await invoke('pack', 'explain', '--cwd', cwd, '--home', home);
  assert.equal(explainRes.code, 0, explainRes.stderr);

  const secondPreview = await invoke('upgrade', '--cwd', cwd, '--home', home, '--json');
  assert.equal(secondPreview.code, 0, secondPreview.stderr);
  assert.equal(JSON.parse(secondPreview.stdout).upToDate, true);
  const secondText = await invoke('upgrade', '--cwd', cwd, '--home', home);
  assert.match(secondText.stdout, /Nothing to upgrade/);
});

test('upgrade and pack migrate refuse tampered packs, skip remote/in-repo packs, and enforce minVegaVersion + future schema', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  git('remote', 'add', 'origin', 'https://github.com/acme/secure-repo.git');

  const localPackDir = join(root, 'ext-pack');
  mkdirSync(localPackDir);
  const localManifestPath = join(localPackDir, 'svega-pack.json');
  writeFileSync(localManifestPath, JSON.stringify({
    version: 1,
    id: 'ext-pack',
    name: 'External Pack',
    scope: 'project',
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'add', localPackDir, '--cwd', cwd, '--home', home)).code, 0);

  const registryPath = join(home, '.config', 'svega', 'packs.json');
  const regBeforeTamper = JSON.parse(readFileSync(registryPath, 'utf8'));
  const originalPin = regBeforeTamper.packs.find((p: { id: string }) => p.id === 'ext-pack').sha256;

  const tamperedText = JSON.stringify({
    version: 1,
    id: 'ext-pack',
    name: 'Tampered On Disk',
    scope: 'project',
  }, null, 2) + '\n';
  writeFileSync(localManifestPath, tamperedText);

  const migrateTampered = await invoke('pack', 'migrate', 'ext-pack', '--apply', '--cwd', cwd, '--home', home);
  assert.equal(migrateTampered.code, 1);
  assert.match(migrateTampered.stderr, /svega pack sync --update-all-checksums/);
  assert.equal(readFileSync(localManifestPath, 'utf8'), tamperedText);
  assert.equal(
    JSON.parse(readFileSync(registryPath, 'utf8')).packs.find((p: { id: string }) => p.id === 'ext-pack').sha256,
    originalPin,
  );

  const upgradeTampered = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home);
  assert.equal(upgradeTampered.code, 1);
  assert.match(upgradeTampered.stdout, /svega pack sync --update-all-checksums/);
  assert.equal(readFileSync(localManifestPath, 'utf8'), tamperedText);
  assert.equal(
    JSON.parse(readFileSync(registryPath, 'utf8')).packs.find((p: { id: string }) => p.id === 'ext-pack').sha256,
    originalPin,
  );

  assert.equal((await invoke('pack', 'remove', 'ext-pack', '--cwd', cwd, '--home', home)).code, 0);

  const inRepoPackDir = join(cwd, 'repo-pack');
  mkdirSync(inRepoPackDir);
  const inRepoManifestPath = join(inRepoPackDir, 'svega-pack.json');
  const inRepoOriginal = JSON.stringify({ version: 1, id: 'in-repo-pack', name: 'In Repo', scope: 'project' }, null, 2) + '\n';
  writeFileSync(inRepoManifestPath, inRepoOriginal);
  assert.equal((await invoke('pack', 'add', './repo-pack', '--cwd', cwd, '--home', home)).code, 0);

  const currentReg = JSON.parse(readFileSync(registryPath, 'utf8'));
  currentReg.packs.push({
    id: 'remote-pack',
    source: 'https://example.test/packs/org.tgz',
    scope: 'org',
    sha256: 'b'.repeat(64),
    addedAt: '2026-01-01T00:00:00.000Z',
  });
  writeFileSync(registryPath, JSON.stringify(currentReg, null, 2) + '\n');

  const trustPath = join(home, '.config', 'svega', 'trust.json');
  const trustExistedBefore = existsSync(trustPath);
  const upgradeSkip = await invoke('upgrade', '--apply', '--all-packs', '--cwd', cwd, '--home', home, '--json');
  assert.equal(upgradeSkip.code, 1);
  const skipData = JSON.parse(upgradeSkip.stdout);
  assert.equal(skipData.outcome, 'needs-attention');
  const skippedIds = (skipData.skipped as { target: string }[]).map((s) => s.target);
  assert.ok(skippedIds.includes('in-repo-pack'));
  assert.ok(skippedIds.includes('remote-pack'));
  assert.equal(readFileSync(inRepoManifestPath, 'utf8'), inRepoOriginal);
  assert.equal(existsSync(trustPath), trustExistedBefore);

  assert.equal((await invoke('pack', 'remove', 'in-repo-pack', '--cwd', cwd, '--home', home)).code, 0);
  assert.equal((await invoke('pack', 'remove', 'remote-pack', '--cwd', cwd, '--home', home)).code, 0);

  const minVersionDir = join(root, 'future-min-pack');
  mkdirSync(minVersionDir);
  writeFileSync(join(minVersionDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    minVegaVersion: '99.0.0',
    id: 'future-min',
    name: 'Future Min',
    scope: 'team',
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'add', minVersionDir, '--cwd', cwd, '--home', home)).code, 0);

  const explainFuture = await invoke('pack', 'explain', '--cwd', cwd, '--home', home);
  assert.equal(explainFuture.code, 1);
  assert.match(explainFuture.stderr, /requires svega >= 99\.0\.0/);

  const checkFuture = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(checkFuture.code, 1);
  assert.match(checkFuture.stderr, /requires svega >= 99\.0\.0/);

  const upgradeFuture = await invoke('upgrade', '--cwd', cwd, '--home', home, '--json');
  assert.equal(upgradeFuture.code, 0, upgradeFuture.stderr);
  assert.ok((JSON.parse(upgradeFuture.stdout).findings as { code: string }[])
    .some((f) => f.code === 'pack-min-version-unsatisfied'));

  const futureSchemaDir = join(root, 'future-schema');
  mkdirSync(futureSchemaDir);
  const futureSchemaFile = join(futureSchemaDir, 'svega-pack.json');
  const futureSchemaText = JSON.stringify({ version: 99, id: 'future-schema', name: 'Future Schema', scope: 'team' }) + '\n';
  writeFileSync(futureSchemaFile, futureSchemaText);
  const migrateFuture = await invoke('pack', 'migrate', futureSchemaDir, '--apply', '--cwd', cwd, '--home', home);
  assert.equal(migrateFuture.code, 1);
  assert.match(migrateFuture.stderr, /newer than this svega supports/);
  assert.equal(readFileSync(futureSchemaFile, 'utf8'), futureSchemaText);
});

test('hook session-start emits a read-only upgrade nudge on stale installs and stays silent when up to date or disabled', async (t) => {
  const { cwd, home, root } = fixture(t);
  const cacheDir = join(root, 'isolated-cache');
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, SVEGA_CACHE_DIR: cacheDir };

  const packDir = join(root, 'boot-pack');
  mkdirSync(packDir);
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'boot-pack',
    name: 'Boot Pack',
    scope: 'project',
    filePatternChecks: [{ id: 'no-fixme', pattern: 'FIXME_NOW', reason: 'Fix before merge' }],
  }));
  assert.equal((await invoke('pack', 'add', packDir, '--cwd', cwd, '--home', home)).code, 0);

  mkdirSync(join(home, '.claude'));
  assert.equal((await invoke('init', '--cwd', cwd, '--home', home)).code, 0);

  const configPath = join(home, '.config', 'svega', 'config.json');
  const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(configPath, JSON.stringify({ ...cfg, lastInitVersion: '0.1.0' }, null, 2) + '\n');

  async function runSessionStart(harness: string, extraEnv: NodeJS.ProcessEnv = env) {
    let stdout = '';
    let stderr = '';
    const code = await runCli(['hook', 'session-start', harness, '--cwd', cwd, '--home', home], {
      cwd,
      env: extraEnv,
      stdin: (async function* () { yield '{}'; })(),
      stdout: (data) => { stdout += data; },
      stderr: (data) => { stderr += data; },
    });
    return { code, stdout, stderr };
  }

  const beforeTree = snapshotTree(home);
  const staleNudge = await runSessionStart('claude');
  assert.equal(staleNudge.code, 0);
  assert.equal(staleNudge.stderr, '');
  const parsed = JSON.parse(staleNudge.stdout);
  assert.match(parsed.hookSpecificOutput.additionalContext, /Vega upgraded to .*Run svega upgrade/);
  assert.deepEqual(snapshotTree(home), beforeTree);
  assert.equal(existsSync(cacheDir), false);

  const mutedReminder = await runSessionStart('claude', { ...env, SVEGA_SESSION_REMINDER: 'off' });
  assert.equal(mutedReminder.code, 0);
  assert.equal(mutedReminder.stdout, '');
  assert.equal(mutedReminder.stderr, '');

  const mutedNudge = await runSessionStart('claude', { ...env, SVEGA_SESSION_NUDGE: 'off' });
  assert.equal(mutedNudge.code, 0);
  assert.equal(mutedNudge.stdout, '');
  assert.equal(mutedNudge.stderr, '');

  assert.equal((await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home)).code, 0);
  const afterUpgrade = await runSessionStart('claude');
  assert.equal(afterUpgrade.code, 0);
  assert.equal(afterUpgrade.stdout, '');
  assert.equal(afterUpgrade.stderr, '');
});

test('upgrade and pack migrate protect in-repo packs from any cwd, follow symlinked pack dirs, and isolate --all-packs', async (t) => {
  const { cwd: repoA, home, root, git: gitA } = fixture(t);
  gitA('config', 'user.email', 'test@example.com');
  gitA('config', 'user.name', 'Test User');
  gitA('remote', 'add', 'origin', 'https://github.com/acme/repo-a.git');
  const inRepoPack = join(repoA, 'packs', 'inrepo-a');
  mkdirSync(inRepoPack, { recursive: true });
  writeFileSync(join(inRepoPack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'inrepo-a', name: 'In-repo A', scope: 'project',
  }, null, 2) + '\n');
  gitA('add', '.');
  gitA('commit', '-m', 'add in-repo pack');

  const outside = join(root, 'outside');
  mkdirSync(outside, { recursive: true });
  const repoB = join(root, 'repo-b');
  mkdirSync(repoB, { recursive: true });
  const gitB = (...args: string[]) => execFileSync('git', args, { cwd: repoB, stdio: 'pipe', encoding: 'utf8' });
  gitB('init', '-b', 'main');
  gitB('config', 'user.email', 'test@example.com');
  gitB('config', 'user.name', 'Test User');
  gitB('remote', 'add', 'origin', 'https://github.com/acme/repo-b.git');
  writeFileSync(join(repoB, 'package.json'), JSON.stringify({ name: 'repo-b', bin: './cli.js' }) + '\n');
  gitB('add', '.');
  gitB('commit', '-m', 'init repo-b');

  assert.equal((await invoke('pack', 'add', './packs/inrepo-a', '--cwd', repoA, '--home', home)).code, 0);
  const beforeInRepo = readFileSync(join(inRepoPack, 'svega-pack.json'), 'utf8');

  const extPack = join(root, 'ext-proj');
  mkdirSync(extPack, { recursive: true });
  writeFileSync(join(extPack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'ext-proj', name: 'External project pack', scope: 'project',
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'add', extPack, '--cwd', outside, '--home', home)).code, 0);
  const symExtPack = join(root, 'sym-ext-pack');
  symlinkSync(extPack, symExtPack);

  const badPack = join(root, 'bad-pack');
  mkdirSync(badPack, { recursive: true });
  writeFileSync(join(badPack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'bad-pack', name: 'Bad pack', scope: 'team',
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'add', badPack, '--cwd', outside, '--home', home)).code, 0);
  writeFileSync(join(badPack, 'svega-pack.json'), JSON.stringify({
    version: 0, id: 'bad-pack', name: 'Bad pack', scope: 'team',
  }, null, 2) + '\n');
  const regPath = join(home, '.config', 'svega', 'packs.json');
  const regRaw = JSON.parse(readFileSync(regPath, 'utf8'));
  const badEntry = regRaw.packs.find((p: { id: string }) => p.id === 'bad-pack');
  badEntry.sha256 = await (async () => {
    const { computeDirectorySha256 } = await import('./core/pack-sources.js');
    return computeDirectorySha256(badPack);
  })();
  writeFileSync(regPath, JSON.stringify(regRaw, null, 2) + '\n');

  const upOut = await invoke('upgrade', '--apply', '--all-packs', '--cwd', outside, '--home', home, '--json');
  assert.equal(upOut.code, 1);
  const upOutJson = JSON.parse(upOut.stdout);
  assert.ok(upOutJson.skipped.some((s: { target: string }) => s.target === 'inrepo-a'));
  assert.ok(upOutJson.skipped.some((s: { target: string }) => s.target === 'bad-pack'));
  assert.equal(readFileSync(join(inRepoPack, 'svega-pack.json'), 'utf8'), beforeInRepo);
  assert.equal(gitA('status', '--porcelain').toString().trim(), '');

  const upRepoB = await invoke('upgrade', '--apply', '--all-packs', '--cwd', repoB, '--home', home, '--json');
  assert.equal(upRepoB.code, 1);
  assert.equal(readFileSync(join(inRepoPack, 'svega-pack.json'), 'utf8'), beforeInRepo);
  const extAfterRepoB = JSON.parse(readFileSync(join(extPack, 'svega-pack.json'), 'utf8'));
  assert.equal(extAfterRepoB.match, undefined);

  assert.equal((await invoke('pack', 'migrate', 'inrepo-a', '--apply', '--match-repo', 'acme/repo-a', '--cwd', outside, '--home', home)).code, 1);
  assert.equal((await invoke('pack', 'migrate', inRepoPack, '--apply', '--match-repo', 'acme/repo-a', '--cwd', outside, '--home', home)).code, 1);
  assert.equal(readFileSync(join(inRepoPack, 'svega-pack.json'), 'utf8'), beforeInRepo);

  const symPreview = await invoke('pack', 'migrate', symExtPack, '--match-repo', 'acme/ext-proj', '--cwd', outside, '--home', home, '--json');
  assert.equal(symPreview.code, 0, symPreview.stderr);
  assert.equal(JSON.parse(symPreview.stdout).packId, 'ext-proj');
});

test('plain naming core: pack migrate normalizes prerelease aliases idempotently, promote emits minVegaVersion 0.2.0, status shows shared-rules-locked & fleet summary, and SessionStart handles untrusted packs', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  git('remote', 'add', 'origin', 'https://github.com/acme/naming-demo.git');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'naming-demo',
    bin: { demo: './bin/demo.js' },
    scripts: { lint: 'node -e "process.exit(0)"' },
  }));
  mkdirSync(join(cwd, 'bin'), { recursive: true });
  writeFileSync(join(cwd, 'bin', 'demo.js'), '#!/usr/bin/env node\nconsole.log("ok");\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'init');

  const prereleaseDir = join(root, 'prerelease-pack');
  mkdirSync(prereleaseDir, { recursive: true });
  const prereleaseManifestPath = join(prereleaseDir, 'svega-pack.json');
  writeFileSync(prereleaseManifestPath, JSON.stringify({
    version: 1,
    id: 'acme-prerelease',
    name: 'Acme Prerelease',
    scope: 'project',
    match: { repos: ['acme/naming-demo'] },
    guard: {
      requireLandingVerdict: { enabled: true, enforce: 'locked', branches: ['main'] },
      patternChecks: [{ id: 'no-eval', pattern: 'eval(', reason: 'Avoid eval', enforce: 'locked' }],
    },
    verify: {
      surfaces: [{ kind: 'cli', launch: 'node ./bin/demo.js', smoke: 'node ./bin/demo.js --help' }],
    },
  }, null, 2) + '\n');

  assert.equal((await invoke('pack', 'add', prereleaseDir, '--cwd', cwd, '--home', home)).code, 0);

  const migrateApply = await invoke('pack', 'migrate', 'acme-prerelease', '--apply', '--cwd', cwd, '--home', home, '--json');
  assert.equal(migrateApply.code, 0, migrateApply.stderr);
  const migratedData = JSON.parse(migrateApply.stdout);
  assert.equal(migratedData.changed, true);
  assert.equal(migratedData.applied, true);
  const onDisk = JSON.parse(readFileSync(prereleaseManifestPath, 'utf8'));
  assert.deepEqual(onDisk.guard, { requirePassingReview: { enabled: true, enforce: 'locked', branches: ['main'] } });
  assert.deepEqual(onDisk.filePatternChecks, [{ id: 'no-eval', pattern: 'eval(', reason: 'Avoid eval', enforce: 'locked' }]);
  assert.deepEqual(onDisk.verify, {
    targets: [{ kind: 'cli', startCommand: 'node ./bin/demo.js', checkInstructions: 'node ./bin/demo.js --help' }],
  });

  const beforeSecondMigrate = readFileSync(prereleaseManifestPath, 'utf8');
  const migrateAgain = await invoke('pack', 'migrate', 'acme-prerelease', '--apply', '--cwd', cwd, '--home', home, '--json');
  assert.equal(migrateAgain.code, 0, migrateAgain.stderr);
  assert.equal(JSON.parse(migrateAgain.stdout).changed, false);
  assert.equal(readFileSync(prereleaseManifestPath, 'utf8'), beforeSecondMigrate);

  const promotedDir = join(root, 'promoted-org');
  const promoteRes = await invoke('pack', 'promote', 'acme-prerelease', '--to', 'org', '--out', promotedDir, '--cwd', cwd, '--home', home);
  assert.equal(promoteRes.code, 0, promoteRes.stderr);
  const promotedManifest = JSON.parse(readFileSync(join(promotedDir, 'svega-pack.json'), 'utf8'));
  assert.equal(promotedManifest.minVegaVersion, '0.2.0');
  assert.equal(promotedManifest.filePatternChecks?.[0]?.id, 'no-eval');
  assert.equal(promotedManifest.guard?.requirePassingReview?.enabled, true);

  assert.equal((await invoke('pack', 'remove', 'acme-prerelease', '--cwd', cwd, '--home', home)).code, 0);
  assert.equal((await invoke('pack', 'add', promotedDir, '--cwd', cwd, '--home', home)).code, 0);

  const lockedStatus = await invoke('status', '--cwd', cwd, '--home', home);
  assert.equal(lockedStatus.code, 0, lockedStatus.stderr);
  assert.match(lockedStatus.stdout, /Check setup\s+Includes shared rules that cannot be overridden/);
  const lockedJson = JSON.parse((await invoke('status', '--cwd', cwd, '--home', home, '--json')).stdout);
  assert.equal(lockedJson.readiness.level, 'shared-rules-locked');

  assert.equal((await invoke('fleet', 'add', '--id', 'item-1', '--title', 'Legacy task', '--branch', 'feat/legacy', '--owner', 'dev', '--cwd', cwd, '--home', home)).code, 0);
  const statusWithFleet = await invoke('status', '--cwd', cwd, '--home', home, '--json');
  assert.equal(statusWithFleet.code, 0, statusWithFleet.stderr);
  assert.equal(JSON.parse(statusWithFleet.stdout).next, 'svega parallel-tasks summary');

  const untrustedHome = join(root, 'untrusted-home');
  mkdirSync(untrustedHome, { recursive: true });
  const untrustedPackDir = join(root, 'untrusted-check-pack');
  mkdirSync(untrustedPackDir, { recursive: true });
  writeFileSync(join(untrustedPackDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'untrusted-check',
    name: 'Untrusted Check',
    scope: 'team',
    checks: [{ id: 'lint', command: 'npm run lint' }],
  }));
  assert.equal((await invoke('pack', 'add', untrustedPackDir, '--cwd', cwd, '--home', untrustedHome)).code, 0);

  let trustStdout = '';
  const trustCode = await runCli(['hook', 'session-start', 'claude', '--cwd', cwd, '--home', untrustedHome], {
    cwd,
    env: { PATH: process.env.PATH, HOME: untrustedHome },
    stdin: (async function* () { yield '{}'; })(),
    stdout: (data) => { trustStdout += data; },
    stderr: () => {},
  });
  assert.equal(trustCode, 0);
  assert.deepEqual(JSON.parse(trustStdout), {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: 'Project commands await approval. Run svega trust status.',
    },
  });
});

test('CLI commands load .svega.json overlays with prerelease aliases cleanly from single raw read', async (t) => {
  const { cwd, home } = fixture(t);
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({
    guard: {
      requireLandingVerdict: { enabled: true, branches: ['main'] },
      patternChecks: [{ id: 'no-bad', pattern: 'FORBIDDEN_TOKEN', reason: 'Do not use' }],
    },
    verify: {
      surfaces: [{ kind: 'cli', launch: 'node ./bin/demo.js', smoke: 'node ./bin/demo.js --help' }],
    },
  }, null, 2) + '\n');

  const statusRes = await invoke('status', '--cwd', cwd, '--home', home, '--json');
  assert.equal(statusRes.code, 0, statusRes.stderr);
  assert.equal(JSON.parse(statusRes.stdout).readiness.level, 'custom-configured');

  const explainRes = await invoke('pack', 'explain', '--cwd', cwd, '--home', home);
  assert.equal(explainRes.code, 0, explainRes.stderr);
  assert.match(explainRes.stdout, /no-bad/);
  assert.match(explainRes.stdout, /startCommand=node \.\/bin\/demo\.js/);

  writeFileSync(join(cwd, 'bad.ts'), 'export const x = "FORBIDDEN_TOKEN";\n');
  const checkRes = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(checkRes.code, 1);
  assert.match(checkRes.stdout, /no-bad/);
});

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

test('check-model unions repository formal/ and pack formalDir, disambiguates collisions, supports pack generate --model-hints, and rejects unimplemented requiredModelChecks', async (t) => {
  const { root, cwd, home } = fixture(t);

  const bin = join(root, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'quint'),
    '#!/bin/sh\necho "[ok] No violation found"\nexit 0\n',
    { mode: 0o755 },
  );
  const env = { PATH: `${bin}:${process.env.PATH ?? ''}` };
  const invokeWithEnv = async (...cliArgs: string[]) => {
    let stdout = '';
    let stderr = '';
    const code = await runCli(cliArgs, {
      env,
      stdout: (data) => { stdout += data; },
      stderr: (data) => { stderr += data; },
    });
    return { code, stdout, stderr };
  };

  mkdirSync(join(cwd, 'formal'), { recursive: true });
  writeFileSync(join(cwd, 'formal', 'repo.qnt'), 'module Repo {}\n');
  writeFileSync(join(cwd, 'formal', 'manifest.json'), JSON.stringify([{
    id: 'shared-id',
    file: 'repo.qnt',
    invariant: 'safe',
    coveredFiles: ['src/repo.ts'],
  }]));

  const packDir = join(root, 'model-pack');
  mkdirSync(join(packDir, 'formal'), { recursive: true });
  writeFileSync(join(packDir, 'formal', 'pack.qnt'), 'module Pack {}\n');
  writeFileSync(join(packDir, 'formal', 'manifest.json'), JSON.stringify([{
    id: 'shared-id',
    file: 'pack.qnt',
    invariant: 'safe',
    coveredFiles: ['src/pack.ts'],
  }, {
    id: 'pack-only',
    file: 'pack.qnt',
    invariant: 'safe',
    coveredFiles: ['src/pack.ts'],
  }]));
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'model-pack',
    name: 'Model Pack',
    scope: 'project',
    formalDir: 'formal',
  }));

  const addRes = await invoke('pack', 'register', packDir, '--cwd', cwd, '--home', home);
  assert.equal(addRes.code, 0, addRes.stderr);

  const allRes = await invokeWithEnv('check-model', '--all', '--cwd', cwd, '--home', home, '--json');
  assert.equal(allRes.code, 0, allRes.stderr);
  const allData = JSON.parse(allRes.stdout);
  assert.equal(allData.status, 'pass');
  assert.equal(allData.results.length, 3);
  assert.ok(allData.results.some((r: { readonly file: string }) => r.file.endsWith('repo.qnt')));
  assert.ok(allData.results.some((r: { readonly file: string }) => r.file.endsWith('pack.qnt')));

  const collisionRes = await invokeWithEnv('check-model', '--spec', 'shared-id', '--cwd', cwd, '--home', home);
  assert.equal(collisionRes.code, 1);
  assert.match(collisionRes.stdout + collisionRes.stderr, /Ambiguous Quint spec shared-id/);
  assert.match(collisionRes.stdout + collisionRes.stderr, /--dir .* --spec shared-id/);

  const disambiguated = await invokeWithEnv(
    'check-model', '--dir', join(cwd, 'formal'), '--spec', 'shared-id', '--cwd', cwd, '--home', home, '--json',
  );
  assert.equal(disambiguated.code, 0, disambiguated.stderr);
  assert.equal(JSON.parse(disambiguated.stdout).results.length, 1);

  mkdirSync(join(cwd, 'src', 'jobs'), { recursive: true });
  writeFileSync(
    join(cwd, 'src', 'jobs', 'retry.ts'),
    'export function run(idempotencyKey: string, attemptCount: number) { return retry(idempotencyKey, attemptCount); }\n',
  );
  const hintPreview = await invoke('pack', 'generate', '--model-hints', '--skip-history', '--cwd', cwd, '--home', home, '--json');
  assert.equal(hintPreview.code, 0, hintPreview.stderr);
  const hintData = JSON.parse(hintPreview.stdout);
  assert.ok(hintData.proposal.models);
  assert.equal(hintData.proposal.modelHints.length, 1);
  assert.equal(hintData.proposal.modelHints[0].area, 'src/jobs');
  assert.equal('modelHints' in hintData.manifest, false);

  const reqPackDir = join(root, 'required-pack');
  mkdirSync(reqPackDir, { recursive: true });
  writeFileSync(join(reqPackDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    minVegaVersion: '0.2.0',
    id: 'required-pack',
    name: 'Required Pack',
    scope: 'project',
    requiredModelChecks: [{ source: 'repository', id: 'shared-id' }],
  }));
  const regReq = await invoke('pack', 'register', reqPackDir, '--cwd', cwd, '--home', home);
  assert.equal(regReq.code, 0, regReq.stderr);

  const checkBlocked = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(checkBlocked.code, 1);
  assert.match(checkBlocked.stdout + checkBlocked.stderr, /model:shared-id \(required\) BLOCK/);

  const formalRes = await invokeWithEnv('check-model', '--all', '--cwd', cwd, '--home', home, '--json');
  assert.equal(formalRes.code, 0, formalRes.stderr);
  assert.equal(JSON.parse(formalRes.stdout).status, 'pass');
});

test('formal gate enforces property violations in check and task run-checks, skips unrelated changes, and integrates with doctor and status', async (t) => {
  const { root, cwd, home } = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.test');

  const docSilent = await invoke('doctor', '--cwd', cwd, '--home', home, '--json');
  const docSilentData = JSON.parse(docSilent.stdout);
  assert.equal(docSilentData.checks.some((c: { readonly id: string }) => c.id === 'models'), false);

  const statusSilent = await invoke('status', '--cwd', cwd, '--home', home, '--json');
  assert.equal(statusSilent.code, 0, statusSilent.stderr);
  const statusSilentData = JSON.parse(statusSilent.stdout);
  assert.equal('models' in statusSilentData, false);

  mkdirSync(join(cwd, 'src', 'pay'), { recursive: true });
  mkdirSync(join(cwd, 'src', 'ui'), { recursive: true });
  mkdirSync(join(cwd, 'formal'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'pay', 'retry.js'), 'export const retry = 1;\n');
  writeFileSync(join(cwd, 'src', 'ui', 'copy.js'), 'export const label = "hi";\n');
  writeFileSync(join(cwd, 'formal', 'retry.qnt'), 'module Retry {}\n');
  writeFileSync(join(cwd, 'formal', 'retry.broken.qnt'), 'module Retry {}\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'Add source and models');
  const baseSha = git('rev-parse', 'HEAD').trim();

  writeFileSync(join(cwd, 'formal', 'manifest.json'), JSON.stringify({
    specs: [{
      id: 'retry-once',
      file: 'retry.qnt',
      main: 'Retry',
      invariant: 'atMostOnce',
      witnessTest: 'retryAfterDeliveryTest',
      bounds: '4',
      coveredFiles: ['src/pay/retry.js'],
      syncedCommitSha: baseSha,
    }],
  }));
  git('add', 'formal/manifest.json');
  git('commit', '--quiet', '-m', 'Add formal manifest');
  const manifestSha = git('rev-parse', 'HEAD').trim();

  const bin = join(root, 'fake-quint-bin');
  const sentinelLog = join(root, 'quint-invocations.log');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'quint'),
    [
      '#!/bin/sh',
      `echo "$*" >> "${sentinelLog}"`,
      'if [ "$1" = "--version" ]; then echo "0.35.0"; exit 0; fi',
      'if [ "$QUINT_MODE" = "violation" ]; then echo "[violation] Counterexample found"; exit 1; fi',
      'if [ "$1" = "test" ]; then echo "1 passing"; exit 0; fi',
      'case "$2" in *.broken.qnt) echo "[violation] Mutant caught"; exit 1 ;; esac',
      'echo "[ok] No violation found"',
      'exit 0',
    ].join('\n') + '\n',
    { mode: 0o755 },
  );

  const invokeEnv = async (env: NodeJS.ProcessEnv, ...cliArgs: string[]) => {
    let stdout = '';
    let stderr = '';
    const code = await runCli(cliArgs, {
      env,
      stdout: (data) => { stdout += data; },
      stderr: (data) => { stderr += data; },
    });
    return { code, stdout, stderr };
  };

  const basePath = process.env.PATH ?? '';
  const pathWithoutQuint = basePath
    .split(delimiter)
    .filter((entry) => {
      const trimmed = entry.trim();
      if (!trimmed) return false;
      return !['quint', 'quint.cmd', 'quint.exe'].some((name) => existsSync(join(trimmed, name)));
    })
    .join(delimiter);
  const envWithQuint = { PATH: `${bin}${delimiter}${basePath}` };
  const envViolation = { PATH: `${bin}${delimiter}${basePath}`, QUINT_MODE: 'violation' };
  const envNoQuint = { PATH: pathWithoutQuint };

  const statusBefore = await invokeEnv(envWithQuint, 'status', '--cwd', cwd, '--home', home);
  assert.equal(statusBefore.code, 0, statusBefore.stderr);
  assert.match(statusBefore.stdout, /Models\s+1 mapped/);
  assert.equal(existsSync(sentinelLog), false);

  writeFileSync(join(cwd, 'src', 'ui', 'copy.js'), 'export const label = "updated";\n');
  const unrelatedCheck = await invokeEnv(envWithQuint, 'check', '--base', manifestSha, '--cwd', cwd, '--home', home, '--json');
  assert.equal(unrelatedCheck.code, 0, unrelatedCheck.stderr);
  assert.equal('models' in JSON.parse(unrelatedCheck.stdout), false);
  assert.equal(existsSync(sentinelLog), false);

  writeFileSync(join(cwd, 'src', 'pay', 'retry.js'), 'export const retry = 2;\n');
  const violationCheck = await invokeEnv(envViolation, 'check', '--base', manifestSha, '--cwd', cwd, '--home', home, '--json');
  assert.equal(violationCheck.code, 1);
  const violationData = JSON.parse(violationCheck.stdout);
  assert.equal(violationData.status, 'fail');
  assert.equal(violationData.models.length, 1);
  assert.equal(violationData.models[0].id, 'retry-once');
  assert.equal(violationData.models[0].solverStatus, 'fail');
  assert.equal(violationData.models[0].blocking, true);

  const baselineRec = await invokeEnv(envViolation, 'baseline', 'record', '--cwd', cwd, '--home', home);
  assert.equal(baselineRec.code, 0, baselineRec.stderr);
  const stillFailsAfterBaseline = await invokeEnv(envViolation, 'check', '--base', manifestSha, '--cwd', cwd, '--home', home);
  assert.equal(stillFailsAfterBaseline.code, 1);

  const missingQuintAdv = await invokeEnv(envNoQuint, 'check', '--base', manifestSha, '--cwd', cwd, '--home', home);
  assert.equal(missingQuintAdv.code, 0, missingQuintAdv.stderr);
  assert.match(missingQuintAdv.stdout, /PASS \(with model warnings\)/);
  assert.match(missingQuintAdv.stdout, /Quint did not run/i);

  const docAdvMissing = await invokeEnv(envNoQuint, 'doctor', '--cwd', cwd, '--home', home, '--json');
  const docAdvData = JSON.parse(docAdvMissing.stdout);
  const modelsCheckAdv = docAdvData.checks.find((c: { readonly id: string }) => c.id === 'models');
  assert.equal(modelsCheckAdv?.status, 'warn');
  assert.match(modelsCheckAdv?.message ?? '', /npm install -g @informalsystems\/quint/);

  const docWithQuint = await invokeEnv(envWithQuint, 'doctor', '--cwd', cwd, '--home', home, '--json');
  const modelsCheckOk = JSON.parse(docWithQuint.stdout).checks.find((c: { readonly id: string }) => c.id === 'models');
  assert.equal(modelsCheckOk?.status, 'ok');
  assert.match(modelsCheckOk?.message ?? '', /0\.35\.0/);

  git('checkout', '--', 'src/ui/copy.js', 'src/pay/retry.js');
  const taskAdd = await invokeEnv(
    envViolation,
    'task', 'add', 'Fix retry guard', '--change', '--owner', 'alice', '--cwd', cwd, '--home', home, '--json',
  );
  assert.equal(taskAdd.code, 0, taskAdd.stderr);
  const addedTask = JSON.parse(taskAdd.stdout);
  const taskWorktree: string = addedTask.item.binding.worktreeRoot;
  writeFileSync(join(taskWorktree, 'src', 'pay', 'retry.js'), 'export const retry = 3;\n');
  execFileSync('git', ['add', 'src/pay/retry.js'], { cwd: taskWorktree, stdio: 'pipe' });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', 'Modify covered retry'], { cwd: taskWorktree, stdio: 'pipe' });

  const taskRunChecks = await invokeEnv(
    envViolation,
    'task', 'run-checks', addedTask.item.id, '--cwd', cwd, '--home', home, '--json',
  );
  assert.equal(taskRunChecks.code, 1);
  const taskRunData = JSON.parse(taskRunChecks.stdout);
  assert.equal(taskRunData.outcome.passed, false);
  assert.equal(taskRunData.item.lastGate.models.length, 1);
  assert.equal(taskRunData.item.lastGate.models[0].id, 'retry-once');
  assert.equal(taskRunData.item.lastGate.models[0].solverStatus, 'fail');

  const reqPackDir = join(root, 'req-model-pack');
  mkdirSync(reqPackDir, { recursive: true });
  writeFileSync(join(reqPackDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    minVegaVersion: '0.2.0',
    id: 'req-model-pack',
    name: 'Required Model Pack',
    scope: 'project',
    requiredModelChecks: [{ source: 'repository', id: 'retry-once' }],
  }));
  const regPack = await invoke('pack', 'register', reqPackDir, '--cwd', cwd, '--home', home);
  assert.equal(regPack.code, 0, regPack.stderr);

  const docReqMissing = await invokeEnv(envNoQuint, 'doctor', '--cwd', cwd, '--home', home, '--json');
  assert.equal(docReqMissing.code, 1);
  const modelsCheckReqErr = JSON.parse(docReqMissing.stdout).checks.find((c: { readonly id: string }) => c.id === 'models');
  assert.equal(modelsCheckReqErr?.status, 'error');
});

test('convergent upgrade: short-name and wildcard match.repos never emit phantom pack-bootstrap-drift', async (t) => {
  for (const selector of ['search', 'acme/*']) {
    const { cwd, home, root, git } = fixture(t);
    git('remote', 'add', 'origin', 'https://github.com/acme/search.git');
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({
      name: '@acme/search',
      version: '1.0.0',
      bin: { search: './bin/search.js' },
    }, null, 2) + '\n');
    mkdirSync(join(cwd, 'bin'), { recursive: true });
    writeFileSync(join(cwd, 'bin', 'search.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
    git('add', '.');
    git('-c', 'user.name=Svega', '-c', 'user.email=svega@example.test', 'commit', '-m', 'Add CLI');

    const packDir = join(root, 'broad-pack');
    mkdirSync(packDir, { recursive: true });
    const manifestPath = join(packDir, 'svega-pack.json');
    const originalManifest = JSON.stringify({
      version: 1,
      id: 'search',
      name: 'Search Policy',
      scope: 'project',
      match: { repos: [selector] },
      filePatternChecks: [{ id: 'no-todo', pattern: 'FIXME_NOW', reason: 'Keep clean' }],
    }, null, 2) + '\n';
    writeFileSync(manifestPath, originalManifest);
    assert.equal((await invoke('pack', 'register', packDir, '--cwd', cwd, '--home', home)).code, 0);

    const statusRes = await invoke('status', '--cwd', cwd, '--home', home, '--json');
    assert.equal(statusRes.code, 0, statusRes.stderr);
    const statusData = JSON.parse(statusRes.stdout);
    assert.equal(statusData.upgrade.upToDate, true, `selector=${selector} should be upToDate in status`);
    assert.deepEqual(statusData.upgrade.findings, []);
    assert.deepEqual(statusData.upgrade.actions, []);

    const previewRes = await invoke('upgrade', '--cwd', cwd, '--home', home, '--json');
    assert.equal(previewRes.code, 0, previewRes.stderr);
    const previewData = JSON.parse(previewRes.stdout);
    assert.equal(previewData.upToDate, true, `selector=${selector} should be upToDate in preview`);
    assert.deepEqual(previewData.findings, []);

    const applyRes = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home, '--json');
    assert.equal(applyRes.code, 0, applyRes.stderr);
    const applyData = JSON.parse(applyRes.stdout);
    assert.equal(applyData.outcome, 'clean');
    assert.equal(applyData.after.upToDate, true);
    assert.equal(readFileSync(manifestPath, 'utf8'), originalManifest);
  }
});

test('convergent upgrade: selectorless project pack outside Git with --all-packs reports manual item, exits 1, and never claims clean', async (t) => {
  const { home, root } = fixture(t);
  const outside = join(root, 'outside-git');
  mkdirSync(outside, { recursive: true });

  const packDir = join(root, 'selectorless-pack');
  mkdirSync(packDir, { recursive: true });
  const manifestPath = join(packDir, 'svega-pack.json');
  const originalManifest = JSON.stringify({
    version: 1,
    id: 'orphan-project',
    name: 'Orphan Project',
    scope: 'project',
  }, null, 2) + '\n';
  writeFileSync(manifestPath, originalManifest);
  assert.equal((await invoke('pack', 'register', packDir, '--cwd', outside, '--home', home)).code, 0);

  const installOnly = await invoke('upgrade', '--cwd', outside, '--home', home);
  assert.equal(installOnly.code, 0, installOnly.stderr);
  assert.match(installOnly.stdout, /Use --cwd to check a repository, or --all-packs to check registered rule sets/);

  const previewAll = await invoke('upgrade', '--all-packs', '--cwd', outside, '--home', home, '--json');
  assert.equal(previewAll.code, 0, previewAll.stderr);
  const previewData = JSON.parse(previewAll.stdout);
  assert.equal(previewData.upToDate, false);
  assert.deepEqual(previewData.actions, []);
  assert.ok(previewData.findings.some((f: { code: string }) => f.code === 'pack-missing-match'));
  assert.equal(previewData.reconciliation.manualCount, 1);

  const applyAllText = await invoke('upgrade', '--apply', '--all-packs', '--cwd', outside, '--home', home);
  assert.equal(applyAllText.code, 1);
  assert.doesNotMatch(applyAllText.stdout, /Nothing to upgrade|Vega is up to date/);
  assert.match(applyAllText.stdout, /pack-missing-match/);
  assert.match(applyAllText.stdout, /Remaining manual items:/);
  assert.equal(readFileSync(manifestPath, 'utf8'), originalManifest);
});

test('convergent upgrade: proven exclusive binding auto-applies cleanly and second apply is a zero-write idempotent no-op', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  git('remote', 'add', 'origin', 'https://github.com/acme/search.git');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: '@acme/search',
    version: '1.0.0',
    bin: { search: './bin/search.js' },
  }, null, 2) + '\n');
  mkdirSync(join(cwd, 'bin'), { recursive: true });
  writeFileSync(join(cwd, 'bin', 'search.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  git('add', '.');
  git('-c', 'user.name=Svega', '-c', 'user.email=svega@example.test', 'commit', '-m', 'Add CLI');

  const packDir = join(root, 'exclusive-pack');
  mkdirSync(packDir, { recursive: true });
  const manifestPath = join(packDir, 'svega-pack.json');
  writeFileSync(manifestPath, JSON.stringify({
    version: 1,
    id: 'acme-search',
    name: 'Acme Search',
    scope: 'project',
    match: { repos: ['acme/search'] },
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'register', packDir, '--cwd', cwd, '--home', home)).code, 0);

  const preview = await invoke('upgrade', '--cwd', cwd, '--home', home, '--json');
  assert.equal(preview.code, 0, preview.stderr);
  const previewData = JSON.parse(preview.stdout);
  assert.equal(previewData.upToDate, false);
  assert.ok(previewData.findings.some((f: { code: string }) => f.code === 'pack-bootstrap-drift'));
  assert.equal(previewData.reconciliation.autoCount, 1);

  const firstApply = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home, '--json');
  assert.equal(firstApply.code, 0, firstApply.stderr);
  const firstData = JSON.parse(firstApply.stdout);
  assert.equal(firstData.outcome, 'clean');
  assert.equal(firstData.after.upToDate, true);
  assert.ok(firstData.applied.some((a: { kind: string }) => a.kind === 'refresh-bootstrap'));

  const beforeSecondHome = snapshotTree(home).filter((entry) => !entry.startsWith('.config/svega/locks:'));
  const beforeSecondManifest = readFileSync(manifestPath, 'utf8');
  const secondApply = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home, '--json');
  assert.equal(secondApply.code, 0, secondApply.stderr);
  const secondData = JSON.parse(secondApply.stdout);
  assert.equal(secondData.outcome, 'clean');
  assert.deepEqual(secondData.applied, []);
  assert.deepEqual(
    snapshotTree(home).filter((entry) => !entry.startsWith('.config/svega/locks:')),
    beforeSecondHome,
  );
  assert.equal(readFileSync(manifestPath, 'utf8'), beforeSecondManifest);
});

test('convergent upgrade: mixed auto + manual applies auto unit, retains manual finding, exits 1, and never claims clean', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  git('remote', 'add', 'origin', 'https://github.com/acme/mixed.git');

  mkdirSync(join(home, '.claude'));
  assert.equal((await invoke('init', '--cwd', cwd, '--home', home)).code, 0);
  const configPath = join(home, '.config', 'svega', 'config.json');
  const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(configPath, JSON.stringify({ ...cfg, lastInitVersion: '0.1.0' }, null, 2) + '\n');

  const packDir = join(root, 'tampered-mixed');
  mkdirSync(packDir, { recursive: true });
  const manifestPath = join(packDir, 'svega-pack.json');
  writeFileSync(manifestPath, JSON.stringify({
    version: 1,
    id: 'tampered-mixed',
    name: 'Mixed Pack',
    scope: 'project',
    match: { repos: ['acme/mixed'] },
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'register', packDir, '--cwd', cwd, '--home', home)).code, 0);
  writeFileSync(manifestPath, JSON.stringify({
    version: 1,
    id: 'tampered-mixed',
    name: 'Tampered Mixed Pack',
    scope: 'project',
    match: { repos: ['acme/mixed'] },
  }, null, 2) + '\n');

  const applyRes = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home);
  assert.equal(applyRes.code, 1);
  assert.doesNotMatch(applyRes.stdout, /Nothing to upgrade|Vega is up to date/);
  assert.match(applyRes.stdout, /Applied:/);
  assert.match(applyRes.stdout, /Remaining manual items:/);
  assert.match(applyRes.stdout, /pack-pin-mismatch/);
  assert.match(applyRes.stdout, /svega pack sync --update-all-checksums/);

  const updatedCfg = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(updatedCfg.lastInitVersion, cliVersion());
});

test('upgrade --check-remote queries stubbed upstream, enforces mutual exclusion, and handles errors cleanly', async (t) => {
  const { cwd, home } = fixture(t);

  async function runWithFetch(argv: readonly string[], remoteFetch?: typeof fetch) {
    let stdout = '';
    let stderr = '';
    const code = await runCli(argv, {
      cwd,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache') },
      stdout: (chunk) => { stdout += chunk; },
      stderr: (chunk) => { stderr += chunk; },
      ...(remoteFetch === undefined ? {} : { remoteFetch }),
    });
    return { code, stdout, stderr };
  }

  // Mutual exclusion with --apply and --all-packs
  const conflictApply = await runWithFetch(['upgrade', '--check-remote', '--apply']);
  assert.equal(conflictApply.code, 1);
  assert.match(conflictApply.stderr, /cannot be combined/);

  const conflictAllPacks = await runWithFetch(['upgrade', '--check-remote', '--all-packs']);
  assert.equal(conflictAllPacks.code, 1);
  assert.match(conflictAllPacks.stderr, /cannot be combined/);

  // --channel without --check-remote
  const orphanChannel = await runWithFetch(['upgrade', '--channel', 'github-main']);
  assert.equal(orphanChannel.code, 1);
  assert.match(orphanChannel.stderr, /requires --check-remote/);

  // github-main different SHA -> exit 0
  const upstreamSha = 'f'.repeat(40);
  const ghRes = await runWithFetch(
    ['upgrade', '--check-remote', '--channel', 'github-main', '--json'],
    (async () => new Response(JSON.stringify({ sha: upstreamSha }), { status: 200 })) as typeof fetch,
  );
  assert.equal(ghRes.code, 0);
  const ghJson = JSON.parse(ghRes.stdout);
  assert.equal(ghJson.channel, 'github-main');
  assert.equal(ghJson.observedUpstream, upstreamSha);
  assert.ok(ghJson.comparison === 'equal' || ghJson.comparison === 'different' || ghJson.comparison === 'unknown');

  // npm-latest newer version -> exit 0
  const npmNewer = await runWithFetch(
    ['upgrade', '--check-remote', '--channel', 'npm-latest', '--json'],
    (async () => new Response(JSON.stringify({ version: '99.0.0' }), { status: 200 })) as typeof fetch,
  );
  assert.equal(npmNewer.code, 0);
  const npmNewerJson = JSON.parse(npmNewer.stdout);
  assert.equal(npmNewerJson.comparison, 'newer-available');
  assert.equal(npmNewerJson.observedUpstream, '99.0.0');

  // npm-latest 404 unpublished -> exit 1
  const npm404 = await runWithFetch(
    ['upgrade', '--check-remote', '--channel', 'npm-latest', '--json'],
    (async () => new Response('Not Found', { status: 404 })) as typeof fetch,
  );
  assert.equal(npm404.code, 1);
  assert.equal(JSON.parse(npm404.stdout).comparison, 'unknown');

  // rate limit 429 -> exit 1
  const rateLimit = await runWithFetch(
    ['upgrade', '--check-remote', '--channel', 'github-main', '--json'],
    (async () => new Response('Too Many Requests', { status: 429 })) as typeof fetch,
  );
  assert.equal(rateLimit.code, 1);
  assert.equal(JSON.parse(rateLimit.stdout).comparison, 'unknown');
});

test('upgrade --apply preserves locally modified copy-mode skill and reports needs-attention with exit 1', async (t) => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(home, '.claude', 'skills', 'svega'), { recursive: true });
  const skillDir = join(home, '.claude', 'skills', 'svega');
  writeFileSync(join(skillDir, 'SKILL.md'), '# User edited skill\n');
  writeFileSync(
    join(skillDir, '.svega-managed-skill'),
    JSON.stringify({
      path: skillDir,
      source: join(process.cwd(), 'skills', 'svega'),
      skill: 'svega',
      version: cliVersion(),
      hashAlgorithm: 'skill-tree-v1',
      contentHash: '0'.repeat(64),
    }) + '\n',
  );

  const preview = await invoke('upgrade', '--cwd', cwd, '--home', home, '--json');
  assert.equal(preview.code, 0);
  const previewJson = JSON.parse(preview.stdout);
  assert.ok(previewJson.findings.some((f: { code: string }) => f.code === 'skills-modified'));

  const applyRes = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home, '--json');
  assert.equal(applyRes.code, 1);
  const applyJson = JSON.parse(applyRes.stdout);
  assert.equal(applyJson.outcome, 'needs-attention');
  assert.ok(applyJson.remainingManual.some((f: { code: string }) => f.code === 'skills-modified'));
  assert.equal(readFileSync(join(skillDir, 'SKILL.md'), 'utf8'), '# User edited skill\n');
});

async function checkSource(t: TestContext, source: string, ...flags: string[]) {
  const { cwd, home } = fixture(t);
  writeFileSync(join(cwd, 'index.ts'), source);
  writeFileSync(join(cwd, 'tsconfig.json'), '{}');
  return invoke('check', '--full', '--cwd', cwd, '--home', home, ...flags);
}

test('check --agent-feedback --json includes agent feedback when the gate fails', async (t) => {
  const result = await checkSource(t, 'export const answer: string = 42;\n', '--agent-feedback', '--json');
  assert.equal(result.code, 1, result.stderr || result.stdout);
  const { agentFeedback } = JSON.parse(result.stdout);
  assert.equal(agentFeedback.status, 'fail');
  assert.deepEqual(agentFeedback.files.map(({ file }: { file: string }) => file), ['index.ts']);
  assert.match(agentFeedback.prompt, /^Fix \d+ findings?:\nindex\.ts\n.*TS2322/);
});

test('check --agent-feedback prints the fix prompt and exits 1 when the gate fails', async (t) => {
  const result = await checkSource(t, 'export const answer: string = 42;\n', '--agent-feedback');
  assert.equal(result.code, 1, result.stderr || result.stdout);
  assert.match(result.stdout, /^Fix \d+ findings?:\nindex\.ts\n.*TS2322/);
});

test('check --agent-feedback --json includes agent feedback when the gate passes', async (t) => {
  const result = await checkSource(t, 'export const answer: number = 42;\n', '--agent-feedback', '--json');
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).agentFeedback.status, 'pass');
});

test('check --json omits agent feedback without --agent-feedback', async (t) => {
  const failed = await checkSource(t, 'export const answer: string = 42;\n', '--json');
  assert.equal(failed.code, 1, failed.stderr || failed.stdout);
  assert.equal('agentFeedback' in JSON.parse(failed.stdout), false);
  const passed = await checkSource(t, 'export const answer: number = 42;\n', '--json');
  assert.equal(passed.code, 0, passed.stderr || passed.stdout);
  assert.equal('agentFeedback' in JSON.parse(passed.stdout), false);
});

test('check --agent-feedback reports success when the gate passes', async (t) => {
  const result = await checkSource(t, 'export const answer: number = 42;\n', '--agent-feedback');
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(result.stdout, 'All checks passed.\n');
});

test('pr export-ruleset --json outputs a default-branch ruleset requiring one approval', async () => {
  const result = await invoke('pr', 'export-ruleset', '--json');
  assert.equal(result.code, 0, result.stderr);
  const config: GithubRulesetConfig = JSON.parse(result.stdout);
  assert.equal(config.name, 'vega-protected-main');
  assert.equal(config.target, 'branch');
  assert.deepEqual(config.conditions.ref_name.include, ['~DEFAULT_BRANCH']);
  const pullRequest = config.rules.find((rule) => rule.type === 'pull_request');
  assert.equal(pullRequest?.parameters.required_approving_review_count, 1);
  assert.equal(config.rules.some((rule) => rule.type === 'required_status_checks'), false);
});

test('pr export-ruleset applies name, branch, required check, and zero approvals', async () => {
  const result = await invoke('pr', 'export-ruleset', '--name', 'custom-main', '--branch', 'main',
    '--required-check', 'check (ubuntu-latest)', '--required-approvals', '0');
  assert.equal(result.code, 0, result.stderr);
  const config: GithubRulesetConfig = JSON.parse(result.stdout);
  assert.equal(config.name, 'custom-main');
  assert.deepEqual(config.conditions.ref_name.include, ['refs/heads/main']);
  const pullRequest = config.rules.find((rule) => rule.type === 'pull_request');
  assert.equal(pullRequest?.parameters.required_approving_review_count, 0);
  const statusChecks = config.rules.find((rule) => rule.type === 'required_status_checks');
  assert.deepEqual(statusChecks?.parameters.required_status_checks, [{ context: 'check (ubuntu-latest)' }]);
});
