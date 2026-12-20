import assert from 'node:assert/strict';

import { join } from 'node:path';

import test from 'node:test';

import { initEmptyMainGitRepo } from './cli-test-runner.test.fixture.js';

import { computeDirectorySha256 } from './core/pack-sources.js';

import { passingSamples, rule, sample, setup } from './cli-pack-synth.test.fixture.js';

test('pack synth-rule prints the synthesized rule', async (t) => {
  const { synth } = setup(t);

  const result = await synth();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { rule });
});

test('pack synth-rule exits 0 when the backtest passes', async (t) => {
  const { synth, write } = setup(t);
  write(JSON.stringify([sample('console.log(value);', true), sample('logger.info(value);', false)]));

  const result = await synth('--samples', 'samples.json');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.rule, rule);
  assert.equal(output.backtest.passed, true);
  assert.equal(output.backtest.truePositives, 1);
  assert.equal(output.backtest.trueNegatives, 1);
});

test('pack synth-rule exits 1 when the backtest fails', async (t) => {
  const { synth, write } = setup(t);
  write(JSON.stringify([sample('logger.info(value);', true)]));

  const result = await synth('--samples', 'samples.json');
  assert.equal(result.status, 1, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.rule, rule);
  assert.equal(output.backtest.passed, false);
  assert.equal(output.backtest.falseNegatives, 1);
});

test('pack synth-rule rejects malformed samples', async (t) => {
  const { synth, write } = setup(t);
  const fails = async (content: string, message: RegExp) => {
    write(content);
    const result = await synth('--samples', 'samples.json');
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  };

  await fails('{not json', /--samples is not valid JSON/);
  await fails('{}', /--samples must contain a JSON array/);
  await fails(JSON.stringify([sample('x', true), { file: 'a.ts', content: 'x' }]), /--samples entry 1 is malformed/);
});

test('pack synth-rule --promote requires --samples', async (t) => {
  const { synth, createPack } = setup(t);
  const pack = createPack('pack');
  const before = pack.read();

  const result = await synth('--promote', 'pack');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--promote requires --samples/);
  assert.equal(pack.read(), before);
});

test('pack synth-rule --promote leaves the manifest untouched when the backtest fails', async (t) => {
  const { synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  const before = pack.read();
  write(JSON.stringify([sample('logger.info(value);', true), sample('other();', false)]));

  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 1, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.backtest.passed, false);
  assert.equal(output.promoted, undefined);
  assert.equal(pack.read(), before);
});

test('pack synth-rule --promote requires matching and non-matching samples', async (t) => {
  const { synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  const before = pack.read();
  write(JSON.stringify([sample('console.log(value);', true)]));

  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /needs at least one matching and one non-matching sample/);
  assert.equal(pack.read(), before);
});

test('pack synth-rule --promote rejects a pack inside a git worktree', async (t) => {
  const { cwd, synth, write, createPack } = setup(t);
  const pack = createPack('repo/pack');
  initEmptyMainGitRepo(join(cwd, 'repo'));
  const before = pack.read();
  write(passingSamples);

  const result = await synth('--samples', 'samples.json', '--promote', 'repo/pack');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot be rewritten by Vega; edit it in the repository/);
  assert.equal(pack.read(), before);
});

test('pack synth-rule --promote adds the rule to an external pack once', async (t) => {
  const { synth, write, createPack } = setup(t);
  const pack = createPack('pack');
  write(passingSamples);

  const result = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.promoted, true);
  assert.equal(output.manifestPath, pack.manifestPath);
  assert.equal(output.sha256, await computeDirectorySha256(pack.dir));
  assert.match(output.notice, /Pack checksum changed/);
  assert.deepEqual(JSON.parse(pack.read()).filePatternChecks, [rule]);

  const promoted = pack.read();
  const repeat = await synth('--samples', 'samples.json', '--promote', 'pack');
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(JSON.parse(repeat.stdout).notice, /checksum unchanged/);
  assert.equal(pack.read(), promoted);
});
