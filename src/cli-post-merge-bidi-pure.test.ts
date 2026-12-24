import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from './cli-main.js';
import { readCheckRuns, readLanding } from './cli-post-merge.js';

const sha = 'ab'.repeat(20);
const hidden = ['\u202a', '\u202e', '\u2066', '\u2069', '\u200b', '\u200f', '\ufeff', '\u001b'];

async function watch(t: TestContext, name: string, baseRefName = 'main'): Promise<{ code: number; output: string }> {
  const root = mkdtempSync(join(tmpdir(), 'svega-post-merge-bidi-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const responses = [
    JSON.stringify({ state: 'MERGED', mergeCommit: { oid: sha }, baseRefName, changedFiles: 1 }),
    JSON.stringify({ nameWithOwner: 'owner/repo' }),
    JSON.stringify({ total_count: 1, check_runs: [
      { id: 7, head_sha: sha, name, status: 'completed', conclusion: 'success', details_url: null },
    ] }),
  ];
  let output = '';
  const sink = { write: (chunk: string) => { output += chunk; return true; } };
  const code = await runCli(['pr', 'watch-post-merge', '42', '--cwd', root, '--home', root], {
    env: { HOME: root },
    stdout: sink,
    stderr: sink,
    workExecutor: async () => ({
      exitCode: 0, signal: null, timedOut: false, durationMs: 0, stderr: Buffer.alloc(0), stdout: Buffer.from(responses.shift() ?? ''),
    }),
  });
  return { code, output };
}

test('watch-post-merge accepts a plain check name as healthy', async (t) => {
  const result = await watch(t, 'build');
  assert.equal(result.code, 0, result.output);
});

test('watch-post-merge does not trust a successful check whose name holds bidi controls', async (t) => {
  for (const name of ['build\u202e', 'bu\u2066ild']) {
    const result = await watch(t, name);
    assert.equal(result.code, 2, result.output);
    assert.match(result.output, /check lookup incomplete/);
    assert.equal(result.output.includes(name), false);
  }
});

test('watch-post-merge does not print a base branch that holds bidi controls', async (t) => {
  const result = await watch(t, 'build', 'main\u202e');
  assert.equal(result.code, 2, result.output);
  assert.equal(result.output.includes('\u202e'), false);
});

test('remote pull request states and error text lose control and format characters', async () => {
  for (const character of hidden) {
    const state = await readLanding(async () => JSON.stringify({ state: `MERGED${character}` }), 42);
    const fail = async (): Promise<string> => { throw new Error(`remote${character}failure`); };
    const landing = await readLanding(fail, 42);
    const checks = await readCheckRuns(fail, sha);
    assert.equal(state.kind, 'unknown');
    assert.equal(landing.kind, 'unknown');
    for (const text of [state.reason, landing.reason, checks.problems.join(' ')]) {
      assert.equal(text.includes(character), false);
    }
    assert.match(landing.reason, /remote failure/);
  }
});
