import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from './cli-main.js';

interface ExampleConfig {
  readonly drivers: readonly { readonly envTemplate: { readonly SVEGA_EXPECTED_JSON: string } }[];
}

interface WatchReport {
  readonly verdict: { readonly status: string; readonly summary: string; readonly revertCommand?: readonly string[] };
}

const sha = 'a'.repeat(40);
const completed = (name: string, conclusion: string | null) => ({ name, status: 'completed', conclusion });
const build = completed('build', 'success');
const scenarios = [
  { id: 'healthy', checks: [build], flags: [] },
  { id: 'completed-null-conclusion-63', checks: [completed('build', null)], flags: [] },
  { id: 'completed-unknown-conclusion-63', checks: [completed('build', 'unknown')], flags: [] },
  { id: 'required-failure', checks: [completed('build', 'failure')], flags: [] },
  { id: 'missing-expected', checks: [completed('lint', 'success')], flags: [] },
  { id: 'publish-only-90', checks: [build, completed('publish', 'failure')], flags: ['--release-check', 'publish'] },
];

test('the watch-post-merge example expects the exit codes and verdicts that the CLI returns', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'svega-watch-example-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');

  const observed: Record<string, unknown> = {};
  for (const { id, checks, flags } of scenarios) {
    const responses = new Map<string, unknown>([
      ['pr view 90', { state: 'MERGED', mergeCommit: { oid: sha }, baseRefName: 'main', changedFiles: 1 }],
      ['repo view --json', { nameWithOwner: 'fixture/repo' }],
      [`api --paginate repos/fixture/repo/commits/${sha}/check-runs?filter=latest&per_page=100`, {
        total_count: checks.length,
        check_runs: checks.map((check, index) => ({ id: index + 1, head_sha: sha, ...check, details_url: null })),
      }],
      [`api repos/fixture/repo/commits/${sha} --jq`, { sha, parents: ['b'.repeat(40)] }],
    ]);
    const unexpected: string[] = [];
    let stdout = '';
    let stderr = '';
    const exit = await runCli([
      'pr', 'watch-post-merge', '90', '--cwd', root, '--home', root, '--expected-check', 'build', ...flags, '--json',
    ], {
      env: { HOME: root },
      stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
      stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
      workExecutor: async (command, args) => {
        const response = command === 'gh' ? responses.get(args.slice(0, 3).join(' ')) : undefined;
        if (response === undefined) unexpected.push([command, ...args].join(' '));
        return {
          exitCode: response === undefined ? 1 : 0, signal: null, timedOut: false, durationMs: 0,
          stdout: Buffer.from(JSON.stringify(response) ?? ''), stderr: Buffer.alloc(0),
        };
      },
    });
    assert.deepEqual(unexpected, [], id);
    assert.equal(stderr, '', id);
    const { verdict }: WatchReport = JSON.parse(stdout);
    assert.doesNotMatch(verdict.summary, /check lookup incomplete/, id);
    observed[id] = { exit, status: verdict.status, revertAdvice: verdict.revertCommand !== undefined };
  }

  const config: ExampleConfig = JSON.parse(
    readFileSync(new URL('../examples/watch-post-merge/verify.json', import.meta.url), 'utf8'),
  );
  assert.deepEqual({ scenarios: observed }, JSON.parse(config.drivers[0]?.envTemplate.SVEGA_EXPECTED_JSON ?? 'null'));
});
