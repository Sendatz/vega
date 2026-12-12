import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { automationHoldDir } from './cli-features.js';
import { listAutomationHolds, resolveAutomationHold } from './core/automation-hold.js';
import { resolveRepoStateDir } from './core/cache.js';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const signingKeys = {
  SVEGA_SIGNING_KEY: 'owner-secret', SVEGA_VERIFIER_SIGNING_KEY: 'verifier-secret', SVEGA_ROOT_SIGNING_KEY: 'root-secret',
};

const driver = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const [spawnLog, path] = process.argv.slice(2);
const keys = Object.keys(process.env).filter((name) => name.endsWith('SIGNING_KEY'));
appendFileSync(spawnLog, [process.env.SVEGA_FEATURE_ID, process.env.SVEGA_HEAD_SHA, ...keys].join(' ') + '\\n');
const state = readFileSync(process.env.SVEGA_REPO_ROOT + '/' + path, 'utf8').trim();
writeFileSync(process.env.SVEGA_OBSERVED_JSON, JSON.stringify({ state }));
`;

interface Feature {
  readonly id: string; readonly status?: string; readonly path?: string; readonly covers?: readonly string[];
}

interface Checks { readonly status: string; readonly failedChecks: readonly string[]; readonly unprovenChecks: readonly string[] }

interface Report {
  readonly mergeCommitSha?: string;
  readonly status?: string;
  readonly healthy?: boolean;
  readonly ci?: Checks;
  readonly release?: Checks;
  readonly holds?: readonly { readonly id: string; readonly featureId: string; readonly reason: string; readonly revision: string }[];
  readonly holdErrors?: readonly string[];
  readonly verdict?: { readonly status: string; readonly failedChecks: readonly string[] };
  readonly features?: {
    readonly status: string;
    readonly reasons: readonly string[];
    readonly selected: readonly string[];
    readonly regressed: readonly string[];
    readonly unproven: readonly string[];
    readonly unscoped: boolean;
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function commit(repo: string, files: Readonly<Record<string, string>>, message: string): string {
  writeFiles(repo, files);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

interface FixtureOptions {
  readonly change?: Readonly<Record<string, string>>;
  readonly features?: readonly Feature[];
  readonly trusted?: boolean;
  readonly base?: Readonly<Record<string, string>>;
}

async function fixture(t: test.TestContext, options: FixtureOptions = {}) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'svega-post-merge-recovery-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const [repo, home, bin, pack, cache] = ['repo', 'home', 'bin', 'pack', 'cache'].map((name) => join(parent, name)) as [
    string, string, string, string, string,
  ];
  const spawnLog = join(parent, 'spawns.log');
  const ghLog = join(parent, 'gh.log');
  const ghState = join(parent, 'gh.json');
  for (const dir of [repo, home, bin]) mkdirSync(dir);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test User');
  git(repo, 'config', 'user.email', 'test@example.com');
  commit(repo, { 'app/state.txt': 'ready\n', 'search/state.txt': 'ready\n', 'README.md': 'readme\n', ...options.base }, 'init');
  git(repo, 'checkout', '-q', '-b', 'feature');
  const change = options.change ?? { 'app/state.txt': 'fixed\n' };
  commit(repo, change, 'change');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'feature');
  const mergeSha = git(repo, 'rev-parse', 'HEAD');

  const features = options.features ?? [{ id: 'app' }, { id: 'search' }];
  writeFiles(pack, {
    'svega-pack.json': JSON.stringify({
      version: 1, id: 'fixture-features', name: 'fixture-features', scope: 'project',
      verify: {
        drivers: features.map(({ id, path = id }) => ({
          id, kind: 'cli',
          exercise: `${JSON.stringify(process.execPath)} "\${packDir}/drive.mjs" ${JSON.stringify(spawnLog)} ${path}/state.txt`,
          envTemplate: { SVEGA_EXPECTED_JSON: '{"state":"fixed"}' },
        })),
        featureMap: features.map(({ id, path = id, covers = [path] }) => ({ id, coveredFiles: covers, driverId: id, required: true })),
      },
    }),
    'drive.mjs': driver,
  });
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const keys = Object.keys(process.env).filter((name) => name.endsWith('SIGNING_KEY'));
fs.appendFileSync(${JSON.stringify(ghLog)}, [...args, ...keys].join(' ') + '\\n');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(ghState)}, 'utf8'));
if (args[0] === 'pr') process.stdout.write(JSON.stringify(state.pr));
else if (args[0] === 'repo') process.stdout.write(JSON.stringify({ nameWithOwner: 'owner/repo' }));
else if (state.checks === null) process.exit(1);
else process.stdout.write(JSON.stringify(state.checks) + '\\n');
`, { mode: 0o755 });

  const passed = { name: 'build', status: 'completed', conclusion: 'success' };
  const gh = {
    pr: { state: 'MERGED', mergeCommit: { oid: mergeSha }, baseRefName: 'main', changedFiles: Object.keys(change).length },
    checks: [passed] as object[],
  };
  const setGh = (next: { readonly pr?: object; readonly checks?: readonly object[] | null } = {}) => writeFileSync(
    ghState, JSON.stringify({ pr: { ...gh.pr, ...next.pr }, checks: next.checks === undefined ? gh.checks : next.checks }),
  );
  setGh();

  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SVEGA_'))),
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: cache,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    ...signingKeys,
  };
  const run = async (args: readonly string[], extra: NodeJS.ProcessEnv = {}) => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath, [cli, '--cwd', repo, '--home', home, ...args], { cwd: repo, env: { ...env, ...extra }, timeout: 120_000 },
      );
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  };
  const registered = await run(['pack', 'register', pack, ...(options.trusted === false ? [] : ['--trust'])]);
  assert.equal(registered.code, 0, registered.stderr);

  const watch = async (...args: string[]) => {
    const result = await run(['pr', 'watch-post-merge', '42', ...args, '--json']);
    assert.notEqual(result.stdout, '', result.stderr);
    return { code: result.code, ...(JSON.parse(result.stdout) as Report) };
  };
  const lines = (path: string) => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : [];
  return {
    parent, repo, cache, pack, mergeSha, run, watch, setGh, passed,
    spawns: () => lines(spawnLog), ghCalls: () => lines(ghLog),
  };
}

const recheck = ['--expected-check', 'build', '--recheck-features'] as const;

test('rechecks the merged commit instead of the current branch head and leaves the repository alone', async (t) => {
  const task = await fixture(t);
  commit(task.repo, { 'app/state.txt': 'changed again\n' }, 'later');
  const observe = () => [
    git(task.repo, 'rev-parse', 'HEAD'), git(task.repo, 'status', '--porcelain', '--untracked-files=all'),
    git(task.repo, 'worktree', 'list', '--porcelain'), git(task.repo, 'for-each-ref'),
  ];
  const before = observe();
  const gitFiles = () => readdirSync(join(task.repo, '.git'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `${join(entry.parentPath, entry.name)} ${readFileSync(join(entry.parentPath, entry.name), 'base64')}`)
    .sort();
  const stored = gitFiles();

  const result = await task.watch(...recheck);
  assert.deepEqual(gitFiles(), stored);

  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.features?.status, 'passed');
  assert.deepEqual(result.features.selected, ['app']);
  assert.deepEqual(task.spawns(), [`app ${task.mergeSha}`]);
  assert.ok(task.ghCalls().every((call) => !call.includes('SIGNING_KEY')), task.ghCalls().join('\n'));
  assert.deepEqual(observe(), before);
});

test('reports a feature regression at the merged commit even when the branch head is fixed', async (t) => {
  const task = await fixture(t, { change: { 'app/state.txt': 'broken\n' } });
  commit(task.repo, { 'app/state.txt': 'fixed\n' }, 'later fix');

  const result = await task.watch(...recheck);

  assert.equal(result.code, 1);
  assert.equal(result.features?.status, 'regressed');
  assert.deepEqual(result.features.regressed, ['app']);
  assert.equal(result.verdict?.status, 'healthy');
});

test('is not proven when the merge commit or its first parent cannot be read', async (t) => {
  const task = await fixture(t);
  for (const oid of ['b'.repeat(40), git(task.repo, 'rev-list', '--max-parents=0', 'HEAD')]) {
    task.setGh({ pr: { mergeCommit: { oid } } });
    const result = await task.watch(...recheck);
    assert.equal(result.code, 1, oid);
    assert.equal(result.features?.status, 'not-proven', oid);
    assert.equal(result.features.unscoped, true, oid);
  }
  assert.deepEqual(task.spawns(), []);
});

test('is not proven when no required feature covers part of the first-parent diff', async (t) => {
  const task = await fixture(t, { change: { 'app/state.txt': 'fixed\n', 'README.md': 'changed\n' } });

  const result = await task.watch(...recheck);

  assert.equal(result.code, 1);
  assert.equal(result.features?.status, 'not-proven');
  assert.equal(result.features.unscoped, true);
  assert.match(result.features.reasons.join('\n'), /README\.md/);
});

test('is not proven when the first-parent diff is smaller than the pull request', async (t) => {
  const task = await fixture(t);
  task.setGh({ pr: { changedFiles: 2 } });

  const result = await task.watch(...recheck);

  assert.equal(result.code, 1);
  assert.equal(result.features?.status, 'not-proven');
  assert.equal(result.features.unscoped, true);
});

test('is not proven when the drivers are untrusted or the merged repository policy was never approved', async (t) => {
  const untrusted = await fixture(t, { trusted: false });
  const first = await untrusted.watch(...recheck);
  assert.equal(first.code, 1);
  assert.equal(first.features?.status, 'not-proven');
  assert.deepEqual(first.features.unproven, ['app']);
  assert.deepEqual(untrusted.spawns(), []);

  const stale = await fixture(t, {
    change: {
      'app/state.txt': 'fixed\n',
      '.svega.json': JSON.stringify({
        verify: {
          drivers: [{ id: 'own', kind: 'cli', exercise: 'true', envTemplate: { SVEGA_EXPECTED_JSON: '{}' } }],
          featureMap: [{ id: 'own', coveredFiles: ['.svega.json'], driverId: 'own', required: true }],
        },
      }),
    },
  });
  const second = await stale.watch(...recheck);
  assert.equal(second.code, 1);
  assert.equal(second.features?.status, 'not-proven');
  assert.deepEqual(second.features.unproven, ['own'], second.features.reasons.join('\n'));
  assert.match(second.features.reasons.join('\n'), /not trusted/);
});

test('does not accept the recheck flag on other pr actions', async (t) => {
  const task = await fixture(t);
  const result = await task.run(['pr', 'check-merge', '--pr', '42', '--recheck-features']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /recheck-features/);
});

const run = (name: string, conclusion: string | null, status = 'completed') => ({ name, status, conclusion });

test('reports CI failure, release failure, and feature regression together', async (t) => {
  const task = await fixture(t, { change: { 'app/state.txt': 'broken\n' } });
  task.setGh({ checks: [run('build', 'failure'), run('publish', 'failure')] });

  const result = await task.watch(...recheck, '--release-check', 'publish');

  assert.equal(result.code, 1);
  assert.equal(result.healthy, false);
  assert.deepEqual([result.ci?.status, result.ci?.failedChecks], ['failed', ['build']]);
  assert.deepEqual([result.release?.status, result.release?.failedChecks], ['failed', ['publish']]);
  assert.deepEqual([result.features?.status, result.features?.regressed], ['regressed', ['app']]);
  assert.equal(result.verdict?.status, 'revert-recommended');
});

test('a missing, pending, or skipped required check is never healthy', async (t) => {
  const task = await fixture(t);
  const cases: readonly (readonly [string, readonly object[]])[] = [
    ['missing', [run('lint', 'success')]],
    ['pending', [run('build', null, 'in_progress')]],
    ['skipped', [run('build', 'skipped')]],
  ];
  for (const [name, checks] of cases) {
    task.setGh({ checks });
    const result = await task.watch(...recheck);
    assert.equal(result.code, 1, name);
    assert.equal(result.healthy, false, name);
    assert.deepEqual([result.ci?.status, result.ci?.unprovenChecks], ['not-proven', ['build']], name);
    assert.equal(result.verdict?.status, 'pending', name);
    assert.equal(result.features?.status, 'passed', name);
  }
  task.setGh({ checks: [run('build', 'success')] });
  const release = await task.watch(...recheck, '--release-check', 'publish');
  assert.deepEqual([release.ci?.status, release.release?.status, release.healthy, release.code], ['passed', 'not-proven', false, 1]);

  task.setGh({ checks: [] });
  const none = await task.watch('--recheck-features');
  assert.deepEqual([none.ci?.status, none.healthy, none.code], ['not-proven', false, 1]);
});

test('unreadable or malformed GitHub data is never healthy when rechecking', async (t) => {
  const task = await fixture(t);
  const cases: readonly (readonly [string, Parameters<typeof task.setGh>[0]])[] = [
    ['checks fail', { checks: null }],
    ['check shape', { checks: [{ status: 'completed' }] }],
    ['base branch', { pr: { baseRefName: 7 } }],
    ['merge commit', { pr: { mergeCommit: null } }],
    ['merge oid', { pr: { mergeCommit: { oid: 'nope' } } }],
    ['state', { pr: { state: 7 } }],
    ['unknown state', { pr: { state: 'SOMETHING' } }],
  ];
  for (const [name, gh] of cases) {
    task.setGh(gh);
    const result = await task.watch(...recheck);
    assert.equal(result.code, 1, name);
    assert.notEqual(result.healthy, true, name);
    assert.notEqual(result.verdict?.status, 'healthy', name);
  }
  task.setGh({ pr: { changedFiles: 'one' } });
  const count = await task.watch(...recheck);
  assert.deepEqual([count.code, count.healthy, count.features?.status], [1, false, 'not-proven']);

  task.setGh({ pr: { state: 'OPEN', mergeCommit: null } });
  const open = await task.watch(...recheck);
  assert.deepEqual([open.status, open.code], ['pending', 0]);
});

const record = [...recheck, '--record-holds'] as const;

function holdDirectory(task: { readonly repo: string; readonly cache: string }): string {
  const commonDir = realpathSync(git(task.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  return automationHoldDir(resolveRepoStateDir(commonDir, { SVEGA_CACHE_DIR: task.cache }));
}

async function held(task: { readonly repo: string; readonly cache: string }): Promise<readonly string[]> {
  return (await listAutomationHolds(holdDirectory(task))).map(({ featureId, reason }) => `${featureId}:${reason}`).sort();
}

test('records nothing without --record-holds, and nothing when everything is proven', async (t) => {
  const task = await fixture(t, { change: { 'app/state.txt': 'broken\n' } });
  await task.watch(...recheck);
  assert.equal(existsSync(holdDirectory(task)), false);

  const healthy = await fixture(t);
  const result = await healthy.watch(...record);
  assert.deepEqual([result.code, result.holds, existsSync(holdDirectory(healthy))], [0, [], false]);

  const alone = await healthy.run(['pr', 'watch-post-merge', '42', '--record-holds']);
  assert.notEqual(alone.code, 0);
  assert.match(alone.stderr, /--record-holds requires --recheck-features/);
});

test('holds the affected feature for a regression, a failed check, or missing proof', async (t) => {
  const cases = [
    ['feature', { change: { 'app/state.txt': 'broken\n' } }, 'success', 'app:feature'],
    ['ci', {}, 'failure', 'app:ci'],
    ['unproven', {}, 'skipped', 'app:missing-proof'],
    ['untrusted', { trusted: false }, 'success', 'app:missing-proof'],
  ] as const;
  for (const [name, options, conclusion, expected] of cases) {
    const task = await fixture(t, options);
    task.setGh({ checks: [run('build', conclusion)] });
    const result = await task.watch(...record);
    assert.equal(result.code, 1, name);
    assert.deepEqual(await held(task), [expected], name);
    assert.deepEqual(result.holds?.map(({ revision }) => revision), [task.mergeSha], name);
  }
});

test('holds @release alone for a release-only problem', async (t) => {
  const task = await fixture(t);
  task.setGh({ checks: [run('build', 'success'), run('publish', 'failure')] });
  const result = await task.watch(...record, '--release-check', 'publish');
  assert.equal(result.code, 1);
  assert.deepEqual(await held(task), ['@release:release']);
});

test('holds everything only when the affected features cannot be determined', async (t) => {
  const uncovered = await fixture(t, { change: { 'app/state.txt': 'fixed\n', 'README.md': 'changed\n' } });
  await uncovered.watch(...record);
  assert.deepEqual(await held(uncovered), ['*:missing-proof']);

  const cases: readonly (readonly [string, Parameters<typeof uncovered.setGh>[0]])[] = [
    ['absent commit', { pr: { mergeCommit: { oid: 'b'.repeat(40) } } }],
    ['no merge commit', { pr: { mergeCommit: null } }],
    ['malformed state', { pr: { state: 7 } }],
    ['absent commit with failed check', { pr: { mergeCommit: { oid: 'b'.repeat(40) } }, checks: [run('build', 'failure')] }],
  ];
  for (const [name, gh] of cases) {
    const task = await fixture(t);
    task.setGh(gh);
    const result = await task.watch(...record);
    assert.equal(result.code, 1, name);
    assert.deepEqual(await held(task), [name.endsWith('failed check') ? '*:ci' : '*:missing-proof'], name);
  }
  const open = await fixture(t);
  open.setGh({ pr: { state: 'OPEN', mergeCommit: null } });
  assert.equal((await open.watch(...record)).code, 0);
  assert.equal(existsSync(holdDirectory(open)), false);
});

test('never restores a resolved or corrupt hold', async (t) => {
  const task = await fixture(t, { change: { 'app/state.txt': 'broken\n' } });
  const first = await task.watch(...record);
  const again = await task.watch(...record);
  assert.deepEqual(again.holds, first.holds);
  const [hold] = first.holds ?? [];
  assert.ok(hold);
  await resolveAutomationHold(holdDirectory(task), hold.id, 'root', 'fixed forward');

  const replayed = await task.watch(...record);
  assert.equal(replayed.code, 1);
  assert.match(replayed.holdErrors?.join('\n') ?? '', /already resolved/);
  assert.deepEqual(await held(task), []);

  const healthy = await fixture(t);
  writeFiles(holdDirectory(healthy), { [`holds/${'d'.repeat(64)}.json`]: '{}' });
  const corrupt = await healthy.watch(...record);
  assert.deepEqual([corrupt.code, corrupt.healthy], [1, false]);
  assert.match(corrupt.holdErrors?.join('\n') ?? '', /Corrupt automation hold/);
});

const operators = { SVEGA_AUTHORIZED_ROOTS: ' release-owner , root ' };

test('lists holds read-only and releases exactly one for an authorized operator', async (t) => {
  const task = await fixture(t, { change: { 'app/state.txt': 'broken\n' } });
  task.setGh({ checks: [run('build', 'success'), run('publish', 'failure')] });
  await task.watch(...record, '--release-check', 'publish');

  const list = async () => {
    const result = await task.run(['pr', 'list-holds', '--json']);
    assert.equal(result.code, 0, result.stderr);
    return (JSON.parse(result.stdout) as { holds: { id: string; featureId: string }[] }).holds;
  };
  const stored = () => readdirSync(holdDirectory(task), { recursive: true }).map(String).sort();
  const before = stored();
  const holds = await list();
  assert.deepEqual(holds.map(({ featureId }) => featureId).sort(), ['@release', 'app']);
  assert.deepEqual(stored(), before);
  const app = holds.find(({ featureId }) => featureId === 'app');
  assert.ok(app);

  const resolve = (...args: string[]) => task.run(['pr', 'resolve-hold', ...args], operators);
  const full = ['--id', app.id, '--by', 'release-owner', '--reason', 'fixed forward'];
  const refusals: readonly (readonly [string, readonly string[], RegExp])[] = [
    ['unauthorized', ['--id', app.id, '--by', 'builder', '--reason', 'x'], /not an authorized operator/],
    ['no reason', ['--id', app.id, '--by', 'root'], /--reason/],
    ['no id', ['--by', 'root', '--reason', 'x'], /exactly one --id/],
    ['two ids', [...full, '--id', app.id], /exactly one --id/],
    ['prefix', ['--id', app.id.slice(0, 12), '--by', 'root', '--reason', 'x'], /No automation hold/],
    ['extra argument', [...full, 'all'], /Unexpected argument/],
  ];
  for (const [name, args, message] of refusals) {
    const result = await resolve(...args);
    assert.notEqual(result.code, 0, name);
    assert.match(result.stderr, message, name);
  }
  const undeployed = await task.run(['pr', 'resolve-hold', ...full]);
  assert.notEqual(undeployed.code, 0);
  assert.deepEqual(stored(), before);

  const released = await resolve(...full);
  assert.equal(released.code, 0, released.stderr);
  assert.deepEqual((await list()).map(({ featureId }) => featureId), ['@release']);
  const retried = await resolve(...full);
  assert.notEqual(retried.code, 0);
  assert.match(retried.stderr, /already resolved/);
  assert.deepEqual((await list()).map(({ featureId }) => featureId), ['@release']);
});

test('keeps prior holds after the policy changes and rejects recovery flags on sibling actions', async (t) => {
  const task = await fixture(t, { change: { 'app/state.txt': 'broken\n' } });
  const [hold] = (await task.watch(...record)).holds ?? [];
  assert.ok(hold);
  writeFiles(join(task.parent, 'extra'), { 'svega-pack.json': JSON.stringify({
    version: 1, id: 'extra', name: 'extra', scope: 'project',
    guard: { protectedPaths: [{ id: 'docs', pattern: 'docs/**', reason: 'review', suggestedCommand: 'ask' }] },
  }) });
  assert.equal((await task.run(['pack', 'register', join(task.parent, 'extra')])).code, 0);
  assert.match((await task.run(['pr', 'list-holds'])).stdout, new RegExp(hold.id));

  for (const args of [
    ['pr', 'list-holds', '--record-holds'],
    ['pr', 'resolve-hold', '--id', hold.id, '--recheck-features'],
    ['pr', 'check-merge', '--pr', '42', '--record-holds'],
    ['pr', 'check-merge', '--pr', '42', '--id', hold.id],
    ['pr', 'watch-post-merge', '42', '--id', hold.id],
  ]) {
    const result = await task.run(args, operators);
    assert.match(result.stderr, /Unknown option/, args.join(' '));
  }
});

async function registerInfraPack(task: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  const infra = join(task.parent, 'infra');
  const spawns = join(task.parent, 'infra.log');
  writeFiles(infra, {
    'svega-pack.json': JSON.stringify({
      version: 1, id: 'infra-features', name: 'infra-features', scope: 'project', match: { stacks: ['infra'] },
      verify: {
        drivers: [{
          id: 'ship-date', kind: 'cli',
          exercise: `${JSON.stringify(process.execPath)} "\${packDir}/drive.mjs" ${JSON.stringify(spawns)} app/state.txt`,
          envTemplate: { SVEGA_EXPECTED_JSON: '{"state":"ready"}' },
        }],
        featureMap: [{ id: 'ship-date', coveredFiles: ['app'], driverId: 'ship-date', required: true }],
      },
    }),
    'drive.mjs': driver,
  });
  assert.equal((await task.run(['pack', 'register', infra, '--trust'])).code, 0);
}

test('selects the merged pack stack from the managed project override, not from the caller checkout', async (t) => {
  const task = await fixture(t, { features: [{ id: 'smoke', path: 'app' }] });
  await registerInfraPack(task);
  const configDir = join(task.parent, 'home', '.config', 'svega');
  const override = (stack: string) => writeFiles(configDir, { 'projects.json': JSON.stringify({
    version: 1, orgs: [], includeDirs: [task.repo], excludeDirs: [], stackOverrides: { repo: stack },
  }) });
  writeFiles(task.repo, { 'main.tf': '' });
  const detected = await task.watch(...recheck);
  assert.deepEqual([detected.code, detected.features?.selected], [0, ['smoke']], JSON.stringify(detected));

  rmSync(join(task.repo, 'main.tf'));
  override('infra');
  const result = await task.watch(...record);

  assert.equal(result.code, 1, JSON.stringify(result));
  assert.equal(result.healthy, false);
  assert.equal(result.features?.status, 'regressed');
  assert.deepEqual([...result.features.selected].sort(), ['ship-date', 'smoke']);
  assert.deepEqual(result.features.regressed, ['ship-date']);
  assert.deepEqual(await held(task), ['ship-date:feature']);
});

test('refuses the merged commit when its repository config changed after approval', async (t) => {
  const approved = '{"stack":"infra"}';
  const task = await fixture(t, {
    features: [{ id: 'smoke', path: 'app', covers: ['app', '.svega.json'] }], base: { '.svega.json': approved },
  });
  await registerInfraPack(task);
  assert.equal((await task.run(['trust', 'approve'])).code, 0);
  const matching = await task.watch(...recheck);
  assert.deepEqual(
    [matching.code, matching.features?.status, matching.features?.regressed], [1, 'regressed', ['ship-date']],
    JSON.stringify(matching),
  );
  git(task.repo, 'checkout', '-q', '-b', 'restack');
  commit(task.repo, { '.svega.json': '{"stack":"generic"}' }, 'change the stack');
  git(task.repo, 'checkout', '-q', 'main');
  git(task.repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'restack');
  const mergeSha = git(task.repo, 'rev-parse', 'HEAD');
  task.setGh({ pr: { mergeCommit: { oid: mergeSha }, changedFiles: 1 } });
  commit(task.repo, { '.svega.json': approved }, 'restore the approved config');
  const spawned = () => [task.spawns(), readFileSync(join(task.parent, 'infra.log'), 'utf8')];
  const before = spawned();

  const result = await task.watch(...record);

  assert.deepEqual(
    [result.code, result.healthy, result.features?.status, result.features?.unscoped, result.features?.selected],
    [1, false, 'not-proven', true, []], JSON.stringify(result),
  );
  assert.match(result.features?.reasons.join('\n') ?? '', /not trusted.*changed after approval/);
  assert.deepEqual(spawned(), before);
  assert.deepEqual(await held(task), ['*:missing-proof']);
});

function localPackFiles(spawns: string): Readonly<Record<string, string>> {
  return {
    'tools/pack/svega-pack.json': JSON.stringify({
      version: 1, id: 'local-features', name: 'local-features', scope: 'project',
      verify: {
        drivers: [{
          id: 'local', kind: 'cli',
          exercise: `${JSON.stringify(process.execPath)} "\${packDir}/drive.mjs" ${JSON.stringify(spawns)} app/state.txt`,
          envTemplate: { SVEGA_EXPECTED_JSON: '{"state":"fixed"}' },
        }],
        featureMap: [{ id: 'local', coveredFiles: ['app'], driverId: 'local', required: true }],
      },
    }),
    'tools/pack/drive.mjs': driver,
  };
}

test('does not authorize a registered pack inside the repository by its source registration alone', async (t) => {
  const spawns = join(mkdtempSync(join(tmpdir(), 'svega-local-pack-')), 'local.log');
  t.after(() => rmSync(dirname(spawns), { recursive: true, force: true }));
  const task = await fixture(t, { base: localPackFiles(spawns) });
  const local = join(task.repo, 'tools', 'pack');
  for (const args of [['pack', 'register', local], ['trust', 'add-source', local]]) {
    assert.equal((await task.run(args)).code, 0, args.join(' '));
  }

  const result = await task.watch(...recheck);

  assert.equal(result.code, 1, JSON.stringify(result));
  assert.equal(result.features?.status, 'not-proven');
  assert.deepEqual(result.features.unproven, ['local']);
  assert.match(result.features.reasons.join('\n'), /not trusted/);
  assert.equal(existsSync(spawns), false);
  assert.deepEqual(task.spawns(), [`app ${task.mergeSha}`]);

  assert.equal((await task.run(['trust', 'approve'])).code, 0);
  const approved = await task.watch(...recheck);
  assert.deepEqual([approved.code, approved.features?.status], [0, 'passed'], JSON.stringify(approved));
  assert.equal(readFileSync(spawns, 'utf8').trim(), `local ${task.mergeSha}`);
});

test('keeps missing-revision incidents of different pull requests separate', async (t) => {
  const task = await fixture(t);
  task.setGh({ pr: { mergeCommit: null } });
  const watch = async (number: string) => {
    const result = await task.run(['pr', 'watch-post-merge', number, ...record, '--json']);
    return { code: result.code, ...(JSON.parse(result.stdout) as Report) };
  };
  const first = await watch('42');
  const second = await watch('43');
  const [held42] = first.holds ?? [];
  const [held43] = second.holds ?? [];
  assert.ok(held42 && held43);
  assert.notEqual(held42.id, held43.id);
  assert.deepEqual(await held(task), ['*:missing-proof', '*:missing-proof']);

  await resolveAutomationHold(holdDirectory(task), held42.id, 'root', 'operator verified PR 42');
  const replayed = await watch('43');

  assert.deepEqual([replayed.code, replayed.holds, replayed.holdErrors], [1, second.holds, []]);
  assert.deepEqual((await listAutomationHolds(holdDirectory(task))).map(({ id }) => id), [held43.id]);
  const resolved = await watch('42');
  assert.match(resolved.holdErrors?.join('\n') ?? '', /already resolved/);
});

test('keeps the merged package identity for managed overrides after the caller renames the package', async (t) => {
  const task = await fixture(t, {
    features: [{ id: 'smoke', path: 'app' }], base: { 'package.json': '{"name":"ledger-before"}' },
  });
  await registerInfraPack(task);
  writeFiles(join(task.parent, 'home', '.config', 'svega'), { 'projects.json': JSON.stringify({
    version: 1, orgs: [], includeDirs: [task.repo], excludeDirs: [],
    stackOverrides: { 'ledger-before': 'infra', 'ledger-after': 'nestjs' },
  }) });
  const regressed = async (state: string, ...args: readonly string[]) => {
    const result = await task.watch(...args);
    assert.deepEqual(
      [result.code, result.healthy, result.mergeCommitSha, result.features?.status, result.features?.regressed],
      [1, false, task.mergeSha, 'regressed', ['ship-date']], `${state}: ${JSON.stringify(result)}`,
    );
    assert.deepEqual([...result.features?.selected ?? []].sort(), ['ship-date', 'smoke'], state);
  };

  await regressed('at the merge', ...recheck);
  commit(task.repo, { 'package.json': '{"name":"ledger-after"}' }, 'rename the package');
  await regressed('after the rename', ...recheck);
  assert.equal(existsSync(holdDirectory(task)), false);
  await regressed('recording', ...record);
  assert.deepEqual(await held(task), ['ship-date:feature']);
});

test('rechecks with the repository-local registered pack of the merge after the caller moves it', async (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'svega-moved-pack-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const spawns = join(outside, 'local.log');
  const files = localPackFiles(spawns);
  const task = await fixture(t, { base: files });
  const local = join(task.repo, 'tools', 'pack');
  const svega = async (...args: readonly string[]) => {
    const result = await task.run(args);
    assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
  };
  await svega('pack', 'register', local);
  await svega('trust', 'add-source', local);
  await svega('trust', 'approve');
  const passes = async (state: string) => {
    const result = await task.watch(...record);
    assert.deepEqual(
      [result.code, result.healthy, result.features?.status, result.holds], [0, true, 'passed', []],
      `${state}: ${JSON.stringify(result)}`,
    );
    assert.deepEqual([...result.features?.selected ?? []].sort(), ['app', 'local'], state);
  };
  const refuses = async (state: string, reason: RegExp) => {
    const before = existsSync(spawns) ? readFileSync(spawns, 'utf8') : '';
    const result = await task.watch(...recheck);
    assert.deepEqual([result.code, result.healthy, result.features?.status], [1, false, 'not-proven'], state);
    assert.match(result.features?.reasons.join('\n') ?? '', reason, state);
    assert.equal(existsSync(spawns) ? readFileSync(spawns, 'utf8') : '', before, state);
  };

  await passes('at the merge');
  git(task.repo, 'mv', 'tools/pack', 'tools/renamed');
  git(task.repo, 'commit', '-q', '-m', 'move the pack');
  await passes('after the move');

  const copy = join(outside, 'copy');
  writeFiles(copy, Object.fromEntries(Object.entries(files).map(([path, content]) => [path.slice('tools/pack/'.length), content])));
  symlinkSync(copy, local);
  await passes('with a later link to an identical pack');
  await svega('trust', 'revoke');
  await refuses('later link without approval', /not trusted/);
  rmSync(local);
  await refuses('moved without approval', /not trusted/);

  commit(task.repo, { '.svega.json': '{}' }, 'add repository config');
  await svega('trust', 'approve');
  await refuses('approval of a config the merge does not have', /not trusted/);
  git(task.repo, 'rm', '-q', '.svega.json');
  git(task.repo, 'commit', '-q', '-m', 'remove repository config');
  await svega('trust', 'approve');
  await passes('approved again');

  const configDir = join(task.parent, 'home', '.config', 'svega');
  const registry = join(configDir, 'packs.json');
  const registered = readFileSync(registry, 'utf8');
  const alias = join(outside, 'alias');
  symlinkSync(task.repo, alias);
  writeFileSync(registry, registered.replaceAll(local, join(alias, 'tools', 'pack')));
  await svega('trust', 'add-source', `${outside}/*`);
  await passes('registered through an alias of the repository');
  const packs = JSON.parse(registered) as { readonly packs: readonly { readonly id: string }[] };
  writeFileSync(registry, JSON.stringify({
    ...packs, packs: packs.packs.map((pack) => pack.id === 'local-features' ? { ...pack, sha256: 'f'.repeat(64) } : pack),
  }));
  await refuses('changed pin', /SHA-256/i);
  writeFileSync(registry, registered.replaceAll(local, join(task.repo, 'tools', 'renamed')));
  await refuses('source that the merge does not have', /ENOENT|no such file/i);
});
