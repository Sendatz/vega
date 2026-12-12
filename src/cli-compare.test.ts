import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  const agents = (...args: string[]) => spawnSync(process.execPath, [cli, 'agents', ...args,
    '--cwd', root, '--home', home], { env, encoding: 'utf8', timeout: 60_000 });
  const writeInput = (input: unknown) => writeFileSync(join(root, 'input.json'), JSON.stringify(input));
  const compare = (input: unknown, ...args: string[]) => {
    writeInput(input);
    return agents('compare', '--input', 'input.json', ...args);
  };
  const wroteState = () => existsSync(home) || existsSync(join(root, 'cache'));
  return { root, agents, writeInput, compare, wroteState };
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

test('agents compare accepts --input before the action', (t) => {
  const { agents, writeInput, wroteState } = setup(t);
  writeInput({ trials });
  const result = agents('--input', 'input.json', 'compare', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.equal((JSON.parse(result.stdout) as { pairedTrials: number }).pairedTrials, 1);
  assert.equal(wroteState(), false);
});

test('other agents actions reject --input before writing anything', (t) => {
  const { root, agents } = setup(t);
  for (const args of [
    ['init', '--input', 'absent.json'],
    ['--input', 'absent.json', 'init'],
    ['init', 'compare', '--input=absent.json'],
    ['init', '--input'],
    ['use', 'compare', '--input', 'absent.json'],
    ['set-role', 'builder', 'target', '--input', 'absent.json'],
    ['set-weights', 'spec', '--input', 'absent.json'],
    ['list', '--input', 'absent.json'],
    ['economics', '--input', 'absent.json'],
    ['--input', 'compare'],
    ['--input', 'absent.json', '--help'],
  ]) {
    const result = agents(...args, '--json');
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
    assert.match(result.stderr, /Unknown option '--input'/, args.join(' '));
    assert.deepEqual(readdirSync(root), [], args.join(' '));
  }
});
