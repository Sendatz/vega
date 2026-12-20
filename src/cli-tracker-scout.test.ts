import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
  const root = mkdtempSync(join(tmpdir(), 'svega-tracker-scout-'));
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

function report(result: { readonly stdout: string }): { readonly candidates: readonly Record<string, unknown>[]; readonly lenses: readonly string[] } {
  return JSON.parse(result.stdout) as { readonly candidates: readonly Record<string, unknown>[]; readonly lenses: readonly string[] };
}

function savedFiles(directory: string): readonly string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true }).map(String);
}

test('GitHub tracker reads a standard-input page and keeps only open issues', async () => {
  const paths = readOnlyFixture();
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
