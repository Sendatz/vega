import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

const samples = [true, true, true, false].map((passed, index) => ({
  runId: `run-${index}`, targetId: 'cheap', passed, timestamp: `2026-01-0${index + 1}T00:00:00Z`, costUsd: 0.5,
}));

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-economics-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const configDir = join(home, '.config', 'svega');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'agents.json'), JSON.stringify({
    version: 1,
    targets: [{ id: 'cheap', harness: 'claude', costTier: 'low' }],
    strategy: { kind: 'fixed', target: 'cheap' },
  }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const economics = (...args: string[]) => spawnSync(process.execPath,
    [cli, 'agents', 'economics', '--cwd', root, '--home', home, ...args], { env, encoding: 'utf8', timeout: 60_000 });
  const write = (content: string) => writeFileSync(join(root, 'samples.json'), content);
  return { economics, write };
}

test('agents economics summarizes run samples per target', (t) => {
  const { economics, write } = setup(t);
  write(JSON.stringify(samples));

  const result = economics('--samples', 'samples.json', '--json');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(Object.hasOwn(output, 'recommendation'), false);
  const [summary] = output.economics;
  assert.equal(summary.totalRuns, 4);
  assert.equal(summary.passedRuns, 3);
  assert.equal(summary.passRate, 0.75);
  assert.equal(summary.averageCostUsd, 0.5);

  assert.match(economics('--samples', 'samples.json').stdout, /cheap\t4\t3\t75\.0%\t0\.5000\t0/);
});

test('agents economics --recommend includes a target recommendation', (t) => {
  const { economics, write } = setup(t);
  write(JSON.stringify(samples));

  const result = economics('--samples', 'samples.json', '--recommend', '--json');
  assert.equal(result.status, 0, result.stderr);
  const { recommendation } = JSON.parse(result.stdout);
  assert.equal(recommendation.target.id, 'cheap');
  assert.equal(recommendation.reason, 'fallback-none-qualified');
});

test('agents economics exits 1 with a clear error on bad input', (t) => {
  const { economics, write } = setup(t);
  const fails = (message: RegExp, ...args: string[]) => {
    const result = economics(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  };

  fails(/--samples is required/);
  write('{not json');
  fails(/--samples is not valid JSON/, '--samples', 'samples.json');
  write('{}');
  fails(/--samples must contain a JSON array/, '--samples', 'samples.json');
  for (const invalid of [null, { ...samples[0], passed: 'yes' }, { ...samples[0], costUsd: -1 }, { ...samples[0], escalatedFromTargetId: 1 }]) {
    write(JSON.stringify([samples[0], invalid]));
    fails(/--samples entry 1 is malformed/, '--samples', 'samples.json');
  }
});
