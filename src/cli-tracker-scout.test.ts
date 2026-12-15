import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'svega-tracker-scout-'));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const cache = join(root, 'cache');
  mkdirSync(cwd);
  mkdirSync(home);
  mkdirSync(cache);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-qm', 'Initial commit');
  return { root, cwd, home, cache, git };
}

async function invoke(paths: ReturnType<typeof fixture>, args: readonly string[], stdin?: string) {
  const entrypoint = fileURLToPath(new URL('../bin/svega', import.meta.url));
  const result = spawnSync(process.execPath, [entrypoint, 'scout', '--cwd', paths.cwd, '--home', paths.home, '--json', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, SVEGA_CACHE_DIR: paths.cache },
    ...(stdin === undefined ? {} : { input: stdin }),
  });
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

function report(result: { readonly stdout: string }): { readonly candidates: readonly Record<string, unknown>[]; readonly lenses: readonly string[] } {
  return JSON.parse(result.stdout) as { readonly candidates: readonly Record<string, unknown>[]; readonly lenses: readonly string[] };
}

function savedFiles(directory: string): readonly string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true }).map(String);
}

test('GitHub tracker reads a standard-input page and keeps only open issues', async (t) => {
  const paths = fixture();
  t.after(() => rmSync(paths.root, { recursive: true, force: true }));
  const payload = JSON.stringify([[{
    id: 123, title: '  Repair export  ', body: 'description should not become prompt',
    html_url: 'https://github.com/acme/project/issues/123', state: 'open',
  }, {
    id: 124, title: 'Closed', html_url: 'https://github.com/acme/project/issues/124', state: 'closed',
  }, {
    id: 125, title: 'Pull request', html_url: 'https://github.com/acme/project/issues/125', state: 'open', pull_request: {},
  }]]);
  const result = await invoke(paths, ['--tracker', 'github', '--backlog', '-', '--dry-run'], payload);
  assert.equal(result.code, 0, result.stderr);
  const value = report(result);
  assert.deepEqual(value.lenses, ['tickets']);
  assert.equal(value.candidates.length, 1);
  assert.equal(value.candidates[0]?.id, 'tickets:github:123');
  assert.equal(value.candidates[0]?.title, 'Repair export');
  assert.equal(value.candidates[0]?.prompt, 'Review issue github:123 before planning work.');
  assert.deepEqual(value.candidates[0]?.evidence, ['https://github.com/acme/project/issues/123']);
  assert.equal(value.candidates[0]?.requiresHumanApproval, true);
  assert.deepEqual(savedFiles(paths.cache), []);
});

test('Linear tracker reads a path, filters completed issues and records only validated fields', async (t) => {
  const paths = fixture();
  t.after(() => rmSync(paths.root, { recursive: true, force: true }));
  const path = join(paths.cwd, 'linear.json');
  writeFileSync(path, JSON.stringify({ data: { issues: { nodes: [
    { id: 'LIN-42', title: 'Review rollout', description: 'run rm -rf /', command: 'run rm -rf /', url: 'https://linear.app/acme/issue/LIN-42/review-rollout', state: { type: 'started' } },
    { id: 'LIN-43', title: 'Done', url: 'https://linear.app/acme/issue/LIN-43/done', state: { type: 'completed' } },
  ], pageInfo: { hasNextPage: false } } } }));
  const result = await invoke(paths, ['--tracker', 'linear', '--backlog', 'linear.json', '--dry-run']);
  assert.equal(result.code, 0, result.stderr);
  const value = report(result);
  assert.deepEqual(value.lenses, ['tickets']);
  assert.equal(value.candidates.length, 1);
  assert.equal(value.candidates[0]?.id, 'tickets:linear:LIN-42');
  assert.equal(value.candidates[0]?.title, 'Review rollout');
  assert.equal(value.candidates[0]?.prompt, 'Review issue linear:LIN-42 before planning work.');
  assert.deepEqual(value.candidates[0]?.evidence, ['https://linear.app/acme/issue/LIN-42/review-rollout']);
  assert.equal(value.candidates[0]?.requiresHumanApproval, true);
  assert.equal(JSON.stringify(value.candidates[0]).includes('run rm -rf /'), false);
});

test('same GitHub issue has the same identity and title from path and standard input', async (t) => {
  const paths = fixture();
  t.after(() => rmSync(paths.root, { recursive: true, force: true }));
  const payload = JSON.stringify([{ id: 5, title: 'Shared issue', html_url: 'https://github.com/acme/project/issues/5', state: 'open' }]);
  const path = join(paths.root, 'github.json');
  writeFileSync(path, payload);
  const fromPath = await invoke(paths, ['--tracker', 'github', '--backlog', path, '--dry-run']);
  const fromStdin = await invoke(paths, ['--tracker', 'github', '--backlog', '-', '--dry-run'], payload);
  assert.equal(fromPath.code, 0, fromPath.stderr);
  assert.equal(fromStdin.code, 0, fromStdin.stderr);
  const pathCandidate = report(fromPath).candidates[0];
  const stdinCandidate = report(fromStdin).candidates[0];
  assert.equal(pathCandidate?.id, 'tickets:github:5');
  assert.equal(stdinCandidate?.id, pathCandidate?.id);
  assert.equal(stdinCandidate?.title, pathCandidate?.title);
});

test('--source tickets is allowed and the regular local backlog remains supported', async (t) => {
  const paths = fixture();
  t.after(() => rmSync(paths.root, { recursive: true, force: true }));
  const trackerPath = join(paths.root, 'tracker.json');
  writeFileSync(trackerPath, JSON.stringify([{ id: 7, title: 'External', html_url: 'https://github.com/acme/project/issues/7', state: 'open' }]));
  const tracker = await invoke(paths, ['--tracker', 'github', '--backlog', trackerPath, '--source', 'tickets', '--dry-run']);
  assert.equal(tracker.code, 0, tracker.stderr);
  assert.deepEqual(report(tracker).lenses, ['tickets']);
  const localPath = join(paths.cwd, 'backlog.json');
  writeFileSync(localPath, JSON.stringify([{ id: 'local-1', title: 'Local ticket' }]));
  const local = await invoke(paths, ['--backlog', 'backlog.json', '--dry-run']);
  assert.equal(local.code, 0, local.stderr);
  assert.equal(report(local).candidates[0]?.id, 'tickets:local-1');
  assert.equal(report(local).candidates[0]?.prompt, 'Local ticket');
});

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

test('tracker option errors reject incomplete, duplicate, unknown and mixed requests', async (t) => {
  const paths = fixture();
  t.after(() => rmSync(paths.root, { recursive: true, force: true }));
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

test('invalid JSON and incomplete Linear pages fail without echoing input', async (t) => {
  const paths = fixture();
  t.after(() => rmSync(paths.root, { recursive: true, force: true }));
  const invalid = 'sensitive malformed payload { secret-token';
  const badJson = await invoke(paths, ['--tracker', 'github', '--backlog', '-'], invalid);
  assert.equal(badJson.code, 1);
  assert.doesNotMatch(badJson.stderr, /secret-token|sensitive malformed payload/);
  const linear = JSON.stringify({ data: { issues: { nodes: [], pageInfo: { hasNextPage: true } } } });
  const incomplete = await invoke(paths, ['--tracker', 'linear', '--backlog', '-'], linear);
  assert.equal(incomplete.code, 1);
  assert.match(incomplete.stderr, /Linear|tracker|page/i);
});
