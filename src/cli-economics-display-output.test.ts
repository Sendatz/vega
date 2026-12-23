import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hermeticGitEnv, initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import type { ActualModelSummary } from './core/routing-economics.js';

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-economics-output-')));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const configDir = join(home, '.config', 'svega');
  mkdirSync(configDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(configDir, 'agents.json'), JSON.stringify({
    version: 1,
    targets: [
      { id: 'cheap', harness: 'claude', costTier: 'low' },
      { id: 'strong', harness: 'codex', costTier: 'high' },
      { id: 'missing', harness: 'gemini', costTier: 'high' },
    ],
    strategy: { kind: 'fixed', target: 'strong' },
  }));
  initCommittedGitRepo(repo, { 'source.js': 'export const value = 1;\n' });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...hermeticGitEnv,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const succeed = async (...args: string[]) => {
    const result = await runCliInProcess([...args, '--cwd', repo, '--home', home], { cwd: repo, env });
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  const samplesPath = join(repo, 'samples.json');
  const writeSamples = (samples: readonly unknown[]) => writeFileSync(samplesPath, JSON.stringify(samples));
  return { succeed, writeSamples, samplesPath };
}

test('agents economics shows unknown and partial model costs and keeps legacy JSON shape', async (t) => {
  const { succeed, writeSamples } = setup(t);
  writeSamples([
    { runId: 'unknown', targetId: 'cheap', passed: true, timestamp: '2026-01-01T00:00:00Z', model: 'small' },
    { runId: 'partial-priced', targetId: 'strong', passed: true, timestamp: '2026-01-02T00:00:00Z', model: 'large', costUsd: 2 },
    { runId: 'partial-unpriced', targetId: 'strong', passed: true, timestamp: '2026-01-03T00:00:00Z', model: 'large' },
    { runId: 'zero', targetId: 'missing', passed: true, timestamp: '2026-01-04T00:00:00Z', model: 'free', costUsd: 0 },
  ]);

  const text = await succeed('agents', 'economics', '--samples', 'samples.json');
  assert.match(text, /small\t1\t1\t0\/1\tunknown/);
  assert.match(text, /large\t2\t2\t1\/2\tunknown \(partial: 2\.0000 from priced runs\)/);
  assert.match(text, /free\t1\t1\t1\/1\t0\.0000/);

  const output: { models: ActualModelSummary[] } = JSON.parse(await succeed('agents', 'economics', '--samples', 'samples.json', '--json'));
  assert.deepEqual(output.models.map(({ model, pricedRuns, totalRuns }) => [model, pricedRuns, totalRuns]), [
    ['free', 1, 1], ['large', 1, 2], ['small', 0, 1],
  ]);
  assert.deepEqual(JSON.parse(await succeed('agents', 'economics', '--json')), { economics: [] });
});

test('economics recommendation paths report uncovered targets and omit the note when all targets are priced', async (t) => {
  const { succeed, writeSamples, samplesPath } = setup(t);
  writeSamples([
    { runId: 'cheap', targetId: 'cheap', passed: true, timestamp: '2026-01-01T00:00:00Z', costUsd: 0.2 },
    { runId: 'strong', targetId: 'strong', passed: true, timestamp: '2026-01-02T00:00:00Z' },
  ]);
  const originalBytes = readFileSync(samplesPath);

  assert.match(await succeed('agents', 'economics', '--samples', 'samples.json', '--recommend'), /no proven cost advantage \(priced runs: cheap 1\/1, strong 0\/1, missing 0\/0\)/);
  const selectedText = await succeed('select-agent', '--economics', '--samples', 'samples.json');
  assert.match(selectedText, /Economics: cheap \([^\n]+\); no proven cost advantage \(priced runs: cheap 1\/1, strong 0\/1, missing 0\/0\)/);
  const selected = JSON.parse(await succeed('select-agent', '--economics', '--samples', 'samples.json', '--json'));
  assert.equal(selected[0].target.id, 'cheap');
  assert.equal(await succeed('select-agent', '--economics', '--samples', 'samples.json', '--target', 'cheap'), await succeed('select-agent', '--target', 'cheap'));
  assert.deepEqual(readFileSync(samplesPath), originalBytes);

  writeSamples([
    { runId: 'cheap', targetId: 'cheap', passed: true, timestamp: '2026-01-01T00:00:00Z', costUsd: 0.2 },
    { runId: 'strong', targetId: 'strong', passed: true, timestamp: '2026-01-02T00:00:00Z', costUsd: 1 },
    { runId: 'missing', targetId: 'missing', passed: true, timestamp: '2026-01-03T00:00:00Z', costUsd: 3 },
  ]);
  assert.doesNotMatch(await succeed('agents', 'economics', '--samples', 'samples.json', '--recommend'), /no proven cost advantage/);
  assert.doesNotMatch(await succeed('select-agent', '--economics', '--samples', 'samples.json'), /no proven cost advantage/);
});
