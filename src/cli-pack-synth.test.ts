import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { initEmptyMainGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { computeDirectorySha256, computeFileSha256 } from './core/pack-sources.js';

const rule = { id: 'no-console', pattern: 'console.log(', reason: 'Use structured logger' };

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-pack-synth-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const run = async (...args: string[]) => runCliInProcess([
    'pack', ...args, '--cwd', cwd, '--home', home, '--json',
  ], { cwd, env, timeoutMs: 60_000 });
  const synth = (...args: string[]) => run(
    'synth-rule', '--id', rule.id, '--pattern', rule.pattern, '--reason', rule.reason, ...args,
  );
  const write = (content: string) => writeFileSync(join(cwd, 'samples.json'), content);
  const createPack = (name: string, extra: object = {}) => {
    const dir = join(cwd, name);
    mkdirSync(dir, { recursive: true });
    const manifestPath = join(dir, 'svega-pack.json');
    writeFileSync(manifestPath, JSON.stringify({ version: 1, id: 'team-pack', name: 'Team Pack', scope: 'team', ...extra }));
    return { dir, manifestPath, read: () => readFileSync(manifestPath, 'utf8') };
  };
  return { home, cwd, run, synth, write, createPack };
}

const sample = (content: string, expectMatch: boolean) => ({ file: 'src/app.ts', content, expectMatch });

test('pack synth-rule prints the synthesized rule', async (t) => {
  const { synth } = setup(t);

  const result = await synth();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { rule });
});

test('pack synth-rule exits 0 when the backtest passes', async (t) => {
  const { synth, write } = setup(t);
  write(JSON.stringify([sample('console.log(value);', true), sample('logger.info(value);', false)]));

  const result = await synth('--samples', 'samples.json');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.rule, rule);
  assert.equal(output.backtest.passed, true);
  assert.equal(output.backtest.truePositives, 1);
  assert.equal(output.backtest.trueNegatives, 1);
});

test('pack synth-rule exits 1 when the backtest fails', async (t) => {
  const { synth, write } = setup(t);
  write(JSON.stringify([sample('logger.info(value);', true)]));

  const result = await synth('--samples', 'samples.json');
  assert.equal(result.status, 1, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.rule, rule);
  assert.equal(output.backtest.passed, false);
  assert.equal(output.backtest.falseNegatives, 1);
});

test('pack synth-rule rejects malformed samples', async (t) => {
  const { synth, write } = setup(t);
  const fails = async (content: string, message: RegExp) => {
    write(content);
    const result = await synth('--samples', 'samples.json');
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  };

  await fails('{not json', /--samples is not valid JSON/);
  await fails('{}', /--samples must contain a JSON array/);
  await fails(JSON.stringify([sample('x', true), { file: 'a.ts', content: 'x' }]), /--samples entry 1 is malformed/);
});

const passingSamples = JSON.stringify([sample('console.log(value);', true), sample('logger.info(value);', false)]);

test('pack synth-rule --promote requires --samples', async (t) => {
  const { synth, createPack } = setup(t);
  const pack = createPack('pack');
  const before = pack.read();

  const result = await synth('--promote', 'pack');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--promote requires --samples/);
  assert.equal(pack.read(), before);
});

test('pack synth-rule --promote leaves the manifest untouched when the backtest fails', async (t) => {
  const { synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  const before = pack.read();
  write(JSON.stringify([sample('logger.info(value);', true), sample('other();', false)]));

  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 1, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.backtest.passed, false);
  assert.equal(output.promoted, undefined);
  assert.equal(pack.read(), before);
});

test('pack synth-rule --promote requires matching and non-matching samples', async (t) => {
  const { synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  const before = pack.read();
  write(JSON.stringify([sample('console.log(value);', true)]));

  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /needs at least one matching and one non-matching sample/);
  assert.equal(pack.read(), before);
});

test('pack synth-rule --promote rejects a pack inside a git worktree', async (t) => {
  const { cwd, synth, write, createPack } = setup(t);
  const pack = createPack('repo/pack');
  initEmptyMainGitRepo(join(cwd, 'repo'));
  const before = pack.read();
  write(passingSamples);

  const result = await synth('--samples', 'samples.json', '--promote', 'repo/pack');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot be rewritten by Vega; edit it in the repository/);
  assert.equal(pack.read(), before);
});

test('pack synth-rule --promote adds the rule to an external pack once', async (t) => {
  const { synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  write(passingSamples);

  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.promoted, true);
  assert.equal(output.manifestPath, pack.manifestPath);
  assert.equal(output.sha256, await computeDirectorySha256(pack.dir));
  assert.match(output.notice, /Pack checksum changed/);
  assert.deepEqual(JSON.parse(pack.read()).filePatternChecks, [rule]);

  const promoted = pack.read();
  const repeat = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(JSON.parse(repeat.stdout).notice, /checksum unchanged/);
  assert.equal(pack.read(), promoted);
});

test('pack synth-rule --promote rejects a conflicting rule ID', async (t) => {
  const { synth, write, createPack } = setup(t);
  const pack = createPack('pack', { filePatternChecks: [{ ...rule, reason: 'Different reason' }] });
  const before = pack.read();
  write(passingSamples);

  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /already exists with a different definition/);
  assert.equal(pack.read(), before);
});

test('pack synth-rule --promote re-pins a registered pack only when it matches its pin', async (t) => {
  const { home, run, synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  const registered = await run('register', pack.dir, '--id', 'team-pack');
  assert.equal(registered.status, 0, registered.stderr);
  write(passingSamples);
  const registry = () => readFileSync(join(home, '.config', 'svega', 'packs.json'), 'utf8');

  writeFileSync(join(pack.dir, 'unreviewed.txt'), 'change');
  const before = pack.read();
  const pinned = registry();
  const drifted = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /SHA-256 mismatch/);
  assert.equal(pack.read(), before);
  assert.equal(registry(), pinned);

  rmSync(join(pack.dir, 'unreviewed.txt'));
  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 0, result.stderr);
  const sha256 = await computeDirectorySha256(pack.dir);
  assert.equal(JSON.parse(result.stdout).sha256, sha256);
  assert.match(JSON.parse(result.stdout).notice, /Re-pinned registered pack team-pack/);
  assert.ok(registry().includes(sha256));
});

test('pack synth-rule --promote rejects a drifted standalone manifest registration', async (t) => {
  const { home, run, synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  const registered = await run('register', pack.manifestPath, '--id', 'manifest-pack');
  assert.equal(registered.status, 0, registered.stderr);
  write(passingSamples);
  const registry = () => readFileSync(join(home, '.config', 'svega', 'packs.json'), 'utf8');

  writeFileSync(pack.manifestPath, `${pack.read()}\n`);
  const before = pack.read();
  const pinned = registry();
  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SHA-256 mismatch for pack manifest-pack/);
  assert.equal(pack.read(), before);
  assert.equal(registry(), pinned);
});

test('pack synth-rule --promote verifies and re-pins every registration of a pack', async (t) => {
  const { home, run, synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  for (const [source, id] of [[pack.manifestPath, 'manifest-pack'], [pack.dir, 'dir-pack'], [pack.dir, 'dir-alias']] as const) {
    const registered = await run('register', source, '--id', id);
    assert.equal(registered.status, 0, registered.stderr);
  }
  write(passingSamples);
  const registryPath = join(home, '.config', 'svega', 'packs.json');
  const registry = () => readFileSync(registryPath, 'utf8');
  const pins = (): Record<string, string> => Object.fromEntries(
    (JSON.parse(registry()) as { packs: { id: string; sha256: string }[] }).packs.map(({ id, sha256 }) => [id, sha256]),
  );

  writeFileSync(join(pack.dir, 'unreviewed.txt'), 'change');
  const before = pack.read();
  const pinned = registry();
  const drifted = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /SHA-256 mismatch for pack dir-pack/);
  assert.equal(pack.read(), before);
  assert.equal(registry(), pinned);

  rmSync(join(pack.dir, 'unreviewed.txt'));
  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 0, result.stderr);
  const directorySha = await computeDirectorySha256(pack.dir);
  assert.deepEqual(pins(), {
    'manifest-pack': await computeFileSha256(pack.manifestPath),
    'dir-pack': directorySha,
    'dir-alias': directorySha,
  });
  const synced = await run('sync');
  assert.equal(synced.status, 0, synced.stderr);
});

test('pack synth-rule --promote rejects a symlinked manifest without touching it', async (t) => {
  const { cwd, home, run, synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  const registered = await run('register', pack.manifestPath, '--id', 'manifest-pack');
  assert.equal(registered.status, 0, registered.stderr);
  const target = join(cwd, 'shared-manifest.json');
  renameSync(pack.manifestPath, target);
  symlinkSync(target, pack.manifestPath);
  write(passingSamples);
  const registryPath = join(home, '.config', 'svega', 'packs.json');
  const before = readFileSync(target, 'utf8');
  const assertRejected = async () => {
    const pinned = readFileSync(registryPath, 'utf8');
    const result = await synth('--samples', 'samples.json', '--promote', 'pack');
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /is a symbolic link/);
    assert.ok(lstatSync(pack.manifestPath).isSymbolicLink());
    assert.equal(readlinkSync(pack.manifestPath), target);
    assert.equal(readFileSync(target, 'utf8'), before);
    assert.equal(readFileSync(registryPath, 'utf8'), pinned);
  };

  await assertRejected();
  writeFileSync(registryPath, JSON.stringify({ version: 1, packs: [] }));
  await assertRejected();
});

test('pack synth-rule --promote rejects a non-regular manifest without reading it', async (t) => {
  const { synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  rmSync(pack.manifestPath);
  if (process.platform === 'win32') mkdirSync(pack.manifestPath);
  else assert.equal(spawnSync('mkfifo', [pack.manifestPath]).status, 0);
  write(passingSamples);

  const result = await synth('--samples', 'samples.json', '--promote', 'pack');

  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /must be a regular file/);
});

test('pack synth-rule --promote handles a manifest-only registration beside a symlink', async (t) => {
  const { home, run, synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  chmodSync(pack.manifestPath, 0o2644);
  const alias = join(pack.dir, 'current.json');
  symlinkSync('svega-pack.json', alias);
  const registered = await run('register', alias, '--id', 'manifest-pack');
  assert.equal(registered.status, 0, registered.stderr);
  const synced = await run('sync');
  assert.equal(synced.status, 0, synced.stderr);
  write(passingSamples);
  const registryPath = join(home, '.config', 'svega', 'packs.json');
  const before = pack.read();
  const pinned = readFileSync(registryPath, 'utf8');
  const mode = () => lstatSync(pack.manifestPath).mode & 0o7777;
  const originalMode = mode();

  chmodSync(registryPath, 0o400);
  const failed = await synth('--samples', 'samples.json', '--promote', 'pack');
  chmodSync(registryPath, 0o600);
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /EACCES|EPERM/);
  assert.equal(pack.read(), before);
  assert.equal(mode(), originalMode);
  assert.equal(readFileSync(registryPath, 'utf8'), pinned);

  for (const notice of [/Pack checksum changed/, /checksum unchanged/]) {
    const result = await synth('--samples', 'samples.json', '--promote', 'pack');
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.match(output.notice, notice);
    assert.equal(output.sha256, await computeFileSha256(pack.manifestPath));
    const resynced = await run('sync');
    assert.equal(resynced.status, 0, resynced.stderr);
  }
});

test('pack synth-rule --promote tolerates a sibling symlink only for a manifest-only registration', async (t) => {
  const { run, synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  chmodSync(pack.manifestPath, 0o640);
  symlinkSync('svega-pack.json', join(pack.dir, 'current.json'));
  write(passingSamples);
  const before = pack.read();

  const unregistered = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(unregistered.status, 1, unregistered.stdout);
  assert.match(unregistered.stderr, /Unsupported pack entry/);
  assert.equal(pack.read(), before);
  assert.equal(lstatSync(pack.manifestPath).mode & 0o7777, 0o640);

  const registered = await run('register', pack.manifestPath, '--id', 'manifest-pack');
  assert.equal(registered.status, 0, registered.stderr);
  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).sha256, await computeFileSha256(pack.manifestPath));
});
