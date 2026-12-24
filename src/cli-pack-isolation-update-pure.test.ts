import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isolatedCliEnv } from './cli-pure.test.fixture.js';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';

interface Registered { readonly id: string; readonly sha256: string }

async function setup(t: TestContext, packBRepo: 'alpha' | 'beta') {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'svega-pack-isolation-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const env = { ...isolatedCliEnv, SVEGA_CACHE_DIR: join(root, 'cache') };
  mkdirSync(home);
  for (const repo of new Set(['alpha', packBRepo])) {
    mkdirSync(join(root, repo));
    initCommittedGitRepo(join(root, repo), {}, 'Initial commit');
  }
  const run = (repo: string, args: readonly string[], input?: string) =>
    runCliInProcess([...args, '--cwd', join(root, repo), '--home', home], { env, ...(input === undefined ? {} : { input }) });
  const hook = (repo: string) => run(repo, ['hook', 'claude'],
    JSON.stringify({ cwd: join(root, repo), tool_name: 'Bash', tool_input: { command: 'date' } }));
  const manifest = (id: string) => join(root, id, 'svega-pack.json');
  const text = (id: string, repo: string, extra: object = {}) =>
    JSON.stringify({ version: 1, id, name: id, scope: 'project', match: { repos: [repo] }, ...extra }, null, 2) + '\n';
  const registry = (): readonly Registered[] =>
    JSON.parse(readFileSync(join(home, '.config', 'svega', 'packs.json'), 'utf8')).packs;
  const pin = (id: string): string => registry().find((entry) => entry.id === id)?.sha256 ?? assert.fail(`${id} is not registered`);
  const snapshot = (sha256: string) => join(root, 'cache', 'packs', 'snapshots', sha256);
  for (const [id, repo] of [['pack-a', 'alpha'], ['pack-b', packBRepo]] as const) {
    mkdirSync(join(root, id));
    writeFileSync(manifest(id), text(id, repo));
    const added = await run('alpha', ['pack', 'register', join(root, id)]);
    assert.equal(added.code, 0, added.stderr);
  }
  const allowed = async (repo: string): Promise<void> => {
    const result = await hook(repo);
    assert.equal(result.code, 0, result.stderr);
  };
  const blocked = async (repo: string): Promise<void> => {
    const result = await hook(repo);
    assert.equal(result.code, 2);
    assert.match(result.stdout + result.stderr, /SHA-256 mismatch for pack pack-b/);
  };
  return { root, run, manifest, text, pin, snapshot, allowed, blocked };
}

test('a drifted pack blocks only the repositories its pinned snapshot applies to', async (t) => {
  const { root, run, manifest, text, pin, snapshot, allowed, blocked } = await setup(t, 'beta');
  writeFileSync(manifest('pack-b'), text('pack-b', 'nobody'));
  await allowed('alpha');
  await blocked('beta');
  const [alphaStatus, betaStatus] = [await run('alpha', ['status']), await run('beta', ['status'])];
  assert.equal(alphaStatus.code, 0, alphaStatus.stderr);
  assert.equal(betaStatus.code, 1);
  assert.match(betaStatus.stderr, /SHA-256 mismatch for pack pack-b/);

  const overlay = join(root, 'alpha', '.svega.json');
  writeFileSync(overlay, JSON.stringify({ packs: ['pack-b'] }));
  const approved = await run('alpha', ['trust', 'approve']);
  assert.equal(approved.code, 0, approved.stderr);
  await blocked('alpha');
  rmSync(overlay);

  const pinned = snapshot(pin('pack-b'));
  writeFileSync(join(pinned, 'svega-pack.json'), text('pack-b', 'nobody'));
  await blocked('alpha');
  rmSync(pinned, { recursive: true });
  await blocked('alpha');
  mkdirSync(pinned);
  writeFileSync(join(pinned, 'svega-pack.json'), text('pack-b', 'beta'));
  await allowed('alpha');

  writeFileSync(manifest('pack-a'), text('pack-a', 'alpha', { extends: ['pack-b'] }));
  assert.equal((await run('alpha', ['pack', 'sync', 'pack-a', '--update-checksum'])).code, 0);
  await blocked('alpha');
});

test('pack update and targeted pack sync change only the named pack', async (t) => {
  const { root, run, manifest, text, pin, snapshot, allowed } = await setup(t, 'alpha');
  const before = { a: pin('pack-a'), b: pin('pack-b'), text: readFileSync(manifest('pack-b'), 'utf8') };
  const candidate = join(root, 'candidate.json');
  const update = (input: string, ...flags: string[]) => {
    writeFileSync(candidate, input);
    return run('alpha', ['pack', 'update', 'pack-b', '--from', candidate, '--json', ...flags]);
  };
  const unchanged = (): void => {
    assert.equal(readFileSync(manifest('pack-b'), 'utf8'), before.text);
    assert.equal(pin('pack-b'), before.b);
  };
  for (const [input, reason] of [
    ['{', /not valid JSON/],
    ['{"version":1}', /./],
    [text('pack-c', 'alpha'), /does not match registered pack pack-b/],
    [text('pack-b', 'alpha', { contract: { openApiSpec: 'missing.yaml' } }), /contract\.openApiSpec/],
  ] as const) {
    const rejected = await update(input);
    assert.equal(rejected.code, 1);
    assert.match(rejected.stderr, reason);
    unchanged();
  }
  const next = text('pack-b', 'alpha', { name: 'Updated' });
  const preview = await update(next, '--dry-run');
  assert.deepEqual(JSON.parse(preview.stdout), { dryRun: true, packId: 'pack-b', packDir: join(root, 'pack-b'), registered: true });
  unchanged();

  const applied = await update(next);
  assert.equal(applied.code, 0, applied.stderr);
  assert.notEqual(pin('pack-b'), before.b);
  assert.deepEqual(JSON.parse(applied.stdout), { updated: true, packId: 'pack-b', packDir: join(root, 'pack-b'), sha256: pin('pack-b') });
  assert.equal(JSON.parse(readFileSync(manifest('pack-b'), 'utf8')).name, 'Updated');
  assert.ok(existsSync(join(snapshot(pin('pack-b')), 'svega-pack.json')));
  await allowed('alpha');

  writeFileSync(manifest('pack-a'), text('pack-a', 'alpha', { name: 'Drifted A' }));
  writeFileSync(manifest('pack-b'), text('pack-b', 'alpha', { name: 'Drifted B' }));
  const refused = await run('alpha', ['pack', 'update', 'pack-b', '--from', '-'], next);
  assert.match(refused.stderr, /SHA-256 mismatch for pack pack-b/);
  const updatedPin = pin('pack-b');
  assert.equal((await run('alpha', ['pack', 'sync', 'pack-b', '--update-checksum'])).code, 0);
  assert.notEqual(pin('pack-b'), updatedPin);
  assert.equal(pin('pack-a'), before.a);
  assert.match((await run('alpha', ['pack', 'sync', '--update-checksum'])).stderr, /--update-checksum requires a pack ID/);
  assert.match((await run('alpha', ['pack', 'sync', 'nope'])).stderr, /Unknown registered policy pack: nope/);
  const forced = await run('alpha', ['pack', 'update', join(root, 'pack-b'), '--from', '-', '--force'], next);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(pin('pack-b'), updatedPin);

  const ruled = await run('alpha', ['pack', 'add-pattern-check', 'pack-b', '--id', 'no-x', '--pattern', 'x', '--reason', 'y']);
  assert.equal(ruled.code, 0, ruled.stderr);
  assert.ok(existsSync(snapshot(pin('pack-b'))));
});
