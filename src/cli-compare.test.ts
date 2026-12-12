import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

const arms = [['low', 'legacy'], ['low', 'hardened'], ['reference', 'legacy'], ['reference', 'hardened']] as const;

const trials = arms.map(([priceTier, gate]) => ({
  taskId: 'task', baseSha: 'base', repeat: 1, priceTier, gate, model: `model-${priceTier}`, observationDays: 14,
  attempts: [{ implementationUsd: 1, verificationUsd: 2, ciUsd: gate === 'hardened' ? null : 0.5,
    humanMinutes: 3, firstFeedbackMs: 500 }],
  accepted: true, heldOutPassed: true, regressed: false,
}));

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-compare-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const compare = (input: unknown, ...args: string[]) => {
    writeFileSync(join(root, 'input.json'), JSON.stringify(input));
    return spawnSync(process.execPath, [cli, 'agents', 'compare', '--cwd', root, '--home', home,
      '--input', 'input.json', ...args], { env, encoding: 'utf8', timeout: 60_000 });
  };
  const wroteState = () => existsSync(home) || existsSync(join(root, 'cache'));
  return { compare, wroteState };
}

test('agents compare reports every arm as JSON and text without writing state', (t) => {
  const { compare, wroteState } = setup(t);
  const json = compare({ trials }, '--json');
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout) as {
    pairedTrials: number; arms: readonly { costPerSuccessUsd: number | null }[];
  };
  assert.equal(report.pairedTrials, 1);
  assert.deepEqual(report.arms.map((arm) => arm.costPerSuccessUsd), [3.5, null, 3.5, null]);
  const text = compare({ trials });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /low\/legacy\tmodel-low\t1\/1\t1\t3\.5000\t-/);
  assert.match(text.stdout, /reference\/hardened\tmodel-reference\t1\/1\t1\tunknown\tciUsd, totalUsd, costPerSuccessUsd/);
  assert.equal(wroteState(), false);
});

test('agents compare rejects input missing an arm without partial output', (t) => {
  const { compare, wroteState } = setup(t);
  for (const args of [[], ['--json']]) {
    const result = compare({ trials: trials.slice(0, 3) }, ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /missing arm reference\/hardened/);
  }
  assert.equal(wroteState(), false);
});
