import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { ensureDir, resolveCacheRoot } from './core/cache.js';
import { execGit } from './core/git.js';

test('the Verified Changes guides link to the workflow and use the same PR identity and commands', () => {
  const guide = 'docs/architecture/verified-changes.md';
  const reference = 'skills/svega/references/cli.md';
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { repository: { url: string } };
  const publishedGuide = pkg.repository.url.replace(/\.git$/u, '') + '/blob/main/' + guide;
  for (const path of [guide, reference, 'README.md', 'README.ja.md']) {
    const url = new URL('../' + path, import.meta.url);
    const text = readFileSync(url, 'utf8');
    const links = [...text.matchAll(/\]\(([^)#\s]+)/gu)].map(match => new URL(match[1] ?? '', url).href);
    const target = path === reference ? publishedGuide : new URL('../' + guide, import.meta.url).href;
    assert.ok(links.includes(target), path);
    assert.doesNotMatch(text, /\$\{?PR_(?:NUMBER|HEAD_SHA)\b/u, path);
    for (const token of ['svega pr verify-features', 'svega pr check-features', 'svega pr watch-post-merge',
      '--recheck-features', '--record-holds', 'list-holds', 'resolve-hold', '--recheck-ref']) {
      assert.ok(text.includes(token), path + ' lacks ' + token);
    }
    if (path === guide || path === reference) {
      for (const token of ['--pr <n> --by <reviewer>', '--pr <n> --mode <shadow|enforce>', 'SVEGA_PR_NUMBER',
        'SVEGA_PR_HEAD_SHA', 'svega land', 'svega work', '--auto-merge', '--merge-queue', '--stacked', '--mode stack',
        '--expected-check', '--release-check', 'resolve-hold <full-id> --by <login> --reason <text> --recheck-ref']) {
        assert.ok(text.includes(token), path + ' lacks ' + token);
      }
      for (const command of ['pr check-merge', 'pr merge', 'task check-merge', 'task merge']) {
        assert.match(text, new RegExp('svega ' + command + ' [^\n]*--risk-auto'), path);
      }
    }
    if (path === guide) {
      assert.match(text, /assert_live_head\(\)/u);
      assert.match(text, /check-features --pr "\$SVEGA_PR_NUMBER".*--trunk "\$SVEGA_MERGE_GROUP_BASE_SHA"/u);
      assert.match(text, /agents compare --input/u);
      assert.match(text, /node scripts\/vega-replay\.mjs/u);
    }
  }
});

interface Hold {
  readonly id: string;
  readonly featureId: string;
  readonly reason: string;
}

async function watchFixture(t: test.TestContext) {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const dir = mkdtempSync(join(cache, 'verified-guide-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'repo');
  const verify = {
    featureMap: [{ id: 'search', driverId: 'read', required: true, coveredFiles: ['search.json'] }],
    drivers: [{
      id: 'read', kind: 'cli', envTemplate: { SVEGA_EXPECTED_JSON: '{"hits":0}' },
      exercise: 'cp "$SVEGA_REPO_ROOT/search.json" "$SVEGA_OBSERVED_JSON"',
    }],
  };
  initCommittedGitRepo(cwd, { '.svega.json': JSON.stringify({ verify }), 'search.json': '{"hits":1}' });
  writeFileSync(join(cwd, 'search.json'), '{"hits":0}');
  await execGit(cwd, ['commit', '-qam', 'land search']);
  const oid = (await execGit(cwd, ['rev-parse', 'HEAD'])).trim();
  await execGit(cwd, ['remote', 'add', 'origin', 'https://github.com/test/repo.git']);
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
case "$1 $2" in
  'pr view') test -n "$PR_DATA" && printf '%s' "$PR_DATA" ;;
  'repo view') printf '%s' '{"nameWithOwner":"test/repo"}' ;;
  'api --paginate') printf '%s' "$RUNS" ;;
  'api graphql') printf '%s' '{"data":{"viewer":{"login":"admin"},"repository":{"nameWithOwner":"test/repo","viewerCanAdminister":true}}}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const env = {
    HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'), SVEGA_CACHE_DIR: join(dir, 'cache'),
    PATH: [dir, process.env.PATH].join(delimiter),
  };
  const approved = await runCliInProcess(['trust', 'approve'], { cwd, env });
  assert.equal(approved.status, 0, approved.stderr);
  const merged = { state: 'MERGED', baseRefName: 'main', mergeCommit: { oid }, changedFiles: 1 };
  return (name: string, pr: object | null = merged, checks: Record<string, string> = {}) => {
    const runs = Object.entries(checks).map(([name, conclusion], i) => ({
      name, conclusion, id: i + 1, head_sha: oid, status: 'completed',
    }));
    const run = (...args: string[]) => runCliInProcess(['pr', ...args, '--json'], {
      cwd, env: {
        ...env, SVEGA_CACHE_DIR: join(dir, name), PR_DATA: pr === null ? '' : JSON.stringify(pr),
        RUNS: JSON.stringify({ total_count: runs.length, check_runs: runs }),
      },
    });
    const list = async () => {
      const result = await run('list-holds');
      assert.equal(result.status, 0, result.stderr);
      return (JSON.parse(result.stdout) as { holds: Hold[] }).holds;
    };
    return { run, list };
  };
}

const watch = ['watch-post-merge', '42'];
const record = [...watch, '--recheck-features', '--record-holds'];

test('watch needs both flags to record and distinguishes unknown from unmerged PRs', async t => {
  const scenario = await watchFixture(t);
  const plain = scenario('plain', undefined, { build: 'failure' });
  for (const flags of [[], ['--recheck-features']]) {
    const result = await plain.run(...watch, ...flags);
    assert.equal(result.status, 1, result.stderr);
    assert.equal((JSON.parse(result.stdout) as { verdict: { status: string } }).verdict.status, 'revert-recommended');
    assert.deepEqual(await plain.list(), []);
  }
  assert.equal((await plain.run(...watch, '--record-holds')).status, 1);
  assert.deepEqual(await plain.list(), []);
  const cases = [
    ['open', { state: 'OPEN' }, []], ['closed', { state: 'CLOSED' }, []],
    ['unknown', { state: 'UNKNOWN' }, [['*', 'missing-proof']]],
    ['unreadable', null, [['*', 'missing-proof']]],
    ['missing-sha', { state: 'MERGED', mergeCommit: null }, [['*', 'missing-proof']]],
  ] as const;
  await Promise.all(cases.map(async ([name, pr, expected]) => {
    const { run, list } = scenario(name, pr);
    const result = await run(...record);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.deepEqual((await list()).map(h => [h.featureId, h.reason]), expected, name);
  }));
});

test('a merged PR scopes holds to the affected feature or release and requires recovery proof', async t => {
  const scenario = await watchFixture(t);
  const cases = [
    ['missing', {}, 2, 'search', 'missing-proof'],
    ['failed', { build: 'failure' }, 1, 'search', 'ci'],
    ['cancelled', { build: 'cancelled' }, 2, 'search', 'missing-proof'],
    ['skipped', { build: 'skipped' }, 2, 'search', 'missing-proof'],
    ['release', { build: 'success', publish: 'failure' }, 1, '@release', 'release'],
  ] as const;
  await Promise.all(cases.map(async ([name, checks, code, scope, reason]) => {
    const { run, list } = scenario(name, undefined, checks);
    const release = name === 'release' ? ['--release-check', 'publish'] : [];
    const result = await run(...record, '--expected-check', 'build', ...release);
    assert.equal(result.status, code, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout) as { features: { status: string }; holds: Hold[] };
    assert.equal(report.features.status, 'passed', result.stdout);
    assert.deepEqual(report.holds.map(h => [h.featureId, h.reason]), [[scope, reason]], name);
    const holds = await list();
    assert.deepEqual(holds, report.holds);
    if (name === 'release') {
      const [hold] = holds;
      assert.ok(hold);
      const resolve = ['resolve-hold', hold.id, '--by', 'admin', '--reason', 'Publish rerun passed'];
      assert.equal((await run(...resolve)).status, 1);
      assert.equal((await run(...resolve, '--recheck-ref', 'sha256:bad')).status, 1);
      assert.deepEqual(await list(), holds);
      const recovered = await run(...resolve, '--recheck-ref', 'https://example.org/runs/42');
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.deepEqual(await list(), []);
    }
  }));
});
