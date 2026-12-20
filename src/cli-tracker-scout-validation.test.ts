import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'svega-tracker-scout-val-'));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const cache = join(root, 'cache');
  mkdirSync(cwd);
  mkdirSync(home);
  mkdirSync(cache);
  initCommittedGitRepo(cwd, {}, 'Initial commit');
  return { root, cwd, home, cache };
}

let cachedReadOnlyPaths: ReturnType<typeof fixture> | undefined;

function readOnlyFixture() {
  if (cachedReadOnlyPaths === undefined) {
    const created = fixture();
    cachedReadOnlyPaths = created;
    process.once('exit', () => {
      try {
        rmSync(created.root, { recursive: true, force: true });
      } catch {}
    });
  }
  return cachedReadOnlyPaths;
}

async function invoke(paths: ReturnType<typeof fixture>, args: readonly string[], stdin?: string) {
  const result = await runCliInProcess(['scout', '--cwd', paths.cwd, '--home', paths.home, '--json', ...args], {
    cwd: process.cwd(),
    env: { ...isolatedGitEnv, HOME: paths.home, SVEGA_CACHE_DIR: paths.cache },
    ...(stdin === undefined ? {} : { input: stdin }),
  });
  return { code: result.code, stdout: result.stdout, stderr: result.stderr };
}

function savedFiles(directory: string): readonly string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true }).map(String);
}

test('tracker dry run does not save candidates and normal mode uses the existing save path', async (t) => {
  const paths = fixture();
  t.after(() => rmSync(paths.root, { recursive: true, force: true }));
  const payload = JSON.stringify([{ id: 8, title: 'Persist me', html_url: 'https://github.com/acme/project/issues/8', state: 'open' }]);
  const dry = await invoke(paths, ['--tracker', 'github', '--backlog', '-', '--dry-run'], payload);
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(savedFiles(paths.cache), []);
  const normal = await invoke(paths, ['--tracker', 'github', '--backlog', '-'], payload);
  assert.equal(normal.code, 0, normal.stderr);
  const candidates = savedFiles(paths.cache);
  assert.ok(candidates.some((entry) => entry.endsWith('candidates.json')));
  const persisted = candidates.find((entry) => entry.endsWith('candidates.json'));
  assert.ok(persisted);
  const value = JSON.parse(readFileSync(join(paths.cache, persisted), 'utf8')) as readonly Record<string, unknown>[];
  assert.equal(value[0]?.id, 'tickets:github:8');
});

test('tracker option errors reject incomplete, duplicate, unknown and mixed requests', async () => {
  const paths = readOnlyFixture();
  const cases: readonly { readonly args: readonly string[]; readonly message: RegExp }[] = [
    { args: ['--tracker'], message: /tracker/i },
    { args: ['--tracker', 'github', '--backlog'], message: /backlog/i },
    { args: ['--tracker', 'github'], message: /backlog/i },
    { args: ['--tracker', 'gitlab', '--backlog', '-'], message: /provider|tracker/i },
    { args: ['--tracker', 'github', '--backlog', '-', '--source', 'tickets,bugs'], message: /source|ticket/i },
    { args: ['--tracker', 'github', '--tracker', 'linear', '--backlog', '-'], message: /once|duplicate|tracker/i },
    { args: ['--tracker', 'github', '--backlog', '-', '--backlog', '-'], message: /once|duplicate|backlog/i },
  ];
  for (const entry of cases) {
    const result = await invoke(paths, entry.args, '[]');
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, entry.message);
  }
});

test('tracker source validation rejects empty and duplicate raw selections before saving', async (t) => {
  const paths = fixture();
  t.after(() => rmSync(paths.root, { recursive: true, force: true }));
  const payload = JSON.stringify([{ id: 9, title: 'Keep saved candidate', html_url: 'https://github.com/acme/project/issues/9', state: 'open' }]);
  const saved = await invoke(paths, ['--tracker', 'github', '--backlog', '-'], payload);
  assert.equal(saved.code, 0, saved.stderr);
  const candidatePath = savedFiles(paths.cache).find((entry) => entry.endsWith('candidates.json'));
  assert.ok(candidatePath);
  const previous = readFileSync(join(paths.cache, candidatePath), 'utf8');
  const cases: readonly { readonly args: readonly string[]; readonly label: string }[] = [
    { args: ['--tracker', 'github', '--backlog', '-', '--source=tickets', '--source='], label: 'repeated source with empty value' },
    { args: ['--tracker', 'github', '--backlog', '-', '--source='], label: 'empty source' },
    { args: ['--tracker', 'github', '--backlog', '-', ''], label: 'empty positional source' },
    { args: ['--tracker', 'github', '--source', '--backlog', '-'], label: 'missing source value' },
    { args: ['--tracker', 'github', '--backlog', '-', '--source', ',tickets'], label: 'leading empty component' },
    { args: ['--tracker', 'github', '--backlog', '-', '--source', 'tickets,'], label: 'trailing empty component' },
    { args: ['--tracker', 'github', '--backlog', '-', '--source', '   '], label: 'whitespace source' },
    { args: ['--tracker', 'github', '--backlog', '-', 'tickets', '--source', 'tickets'], label: 'duplicate positional and source aliases' },
    { args: ['--tracker', 'github', '--backlog', '-', '--source', 'tickets', '--lens', 'tickets'], label: 'duplicate source and lens aliases' },
  ];
  for (const entry of cases) {
    const result = await invoke(paths, entry.args, payload);
    assert.equal(result.code, 1, `${entry.label}: ${result.stdout}`);
    assert.equal(readFileSync(join(paths.cache, candidatePath), 'utf8'), previous, `${entry.label} replaced saved candidates`);
  }
});

test('invalid JSON and incomplete Linear pages fail without echoing input', async () => {
  const paths = readOnlyFixture();
  const invalid = 'sensitive malformed payload { secret-token';
  const badJson = await invoke(paths, ['--tracker', 'github', '--backlog', '-'], invalid);
  assert.equal(badJson.code, 1);
  assert.doesNotMatch(badJson.stderr, /secret-token|sensitive malformed payload/);
  const linear = JSON.stringify({ data: { issues: { nodes: [], pageInfo: { hasNextPage: true } } } });
  const incomplete = await invoke(paths, ['--tracker', 'linear', '--backlog', '-'], linear);
  assert.equal(incomplete.code, 1);
  assert.match(incomplete.stderr, /Linear|tracker|page/i);
});
