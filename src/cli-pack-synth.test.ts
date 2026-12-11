import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const rule = { id: 'no-console', pattern: 'console.log(', reason: 'Use structured logger' };

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-pack-synth-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const synth = (...args: string[]) => spawnSync(process.execPath, [
    cli, 'pack', 'synth-rule', '--id', rule.id, '--pattern', rule.pattern, '--reason', rule.reason,
    '--cwd', root, '--home', home, '--json', ...args,
  ], { env, encoding: 'utf8', timeout: 60_000 });
  const write = (content: string) => writeFileSync(join(root, 'samples.json'), content);
  return { synth, write };
}

const sample = (content: string, expectMatch: boolean) => ({ file: 'src/app.ts', content, expectMatch });

test('pack synth-rule prints the synthesized rule', (t) => {
  const { synth } = setup(t);

  const result = synth();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { rule });
});

test('pack synth-rule exits 0 when the backtest passes', (t) => {
  const { synth, write } = setup(t);
  write(JSON.stringify([sample('console.log(value);', true), sample('logger.info(value);', false)]));

  const result = synth('--samples', 'samples.json');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.rule, rule);
  assert.equal(output.backtest.passed, true);
  assert.equal(output.backtest.truePositives, 1);
  assert.equal(output.backtest.trueNegatives, 1);
});

test('pack synth-rule exits 1 when the backtest fails', (t) => {
  const { synth, write } = setup(t);
  write(JSON.stringify([sample('logger.info(value);', true)]));

  const result = synth('--samples', 'samples.json');
  assert.equal(result.status, 1, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.rule, rule);
  assert.equal(output.backtest.passed, false);
  assert.equal(output.backtest.falseNegatives, 1);
});

test('pack synth-rule rejects malformed samples', (t) => {
  const { synth, write } = setup(t);
  const fails = (content: string, message: RegExp) => {
    write(content);
    const result = synth('--samples', 'samples.json');
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  };

  fails('{not json', /--samples is not valid JSON/);
  fails('{}', /--samples must contain a JSON array/);
  fails(JSON.stringify([sample('x', true), { file: 'a.ts', content: 'x' }]), /--samples entry 1 is malformed/);
});
