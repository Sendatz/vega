import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultBacktestStorePath, defaultStructuralFixStorePath } from './core/evolution-store.js';
import { makeFixture } from './work-cli.test.fixture.js';

type Fixture = ReturnType<typeof makeFixture>;

async function json(fx: Fixture, args: readonly string[]): Promise<unknown> {
  const result = await fx.run([...args, '--json']);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function refuses(fx: Fixture, args: readonly string[], message: RegExp): Promise<void> {
  const result = await fx.run(args);
  assert.equal(result.code, 1);
  assert.match(result.stderr, message);
}

function synthArgs(fx: Fixture, ...extra: string[]): string[] {
  const samples = join(fx.root, 'samples.json');
  writeFileSync(samples, JSON.stringify([
    { file: 'a.ts', content: 'console.log(1)', expectMatch: true },
    { file: 'a.ts', content: 'logger.info(1)', expectMatch: false },
  ]));
  return ['pack', 'synth-rule', '--id', 'no-console', '--pattern', 'console.log(', '--reason', 'Use logger', '--samples', samples, ...extra];
}

function createPack(fx: Fixture): string {
  const dir = join(fx.root, 'pack');
  mkdirSync(dir);
  writeFileSync(join(dir, 'svega-pack.json'), JSON.stringify({ version: 1, id: 'team-pack', name: 'Team Pack', scope: 'team' }));
  return dir;
}

test('pack synth-rule records backtests outside the repository', async (t) => {
  const fx = makeFixture(t);
  const path = defaultBacktestStorePath(fx.stateDir());
  assert.deepEqual(await json(fx, ['pack', 'backtests']), { available: false, items: [] });
  await json(fx, synthArgs(fx, '--no-record'));
  assert.equal(existsSync(path), false);

  const first = await json(fx, synthArgs(fx, '--cause', 'logging/raw', '--at', '2026-01-02T10:00:00Z')) as { recorded: unknown };
  const item = {
    id: 'bt-1', ruleId: 'no-console', passed: true, promoted: false, sampleCount: 2, truePositives: 1, trueNegatives: 1,
    falsePositives: 0, falseNegatives: 0, recordedAt: '2026-01-02T10:00:00.000Z', causeId: 'logging/raw',
  };
  assert.deepEqual(first.recorded, item);
  await json(fx, synthArgs(fx, '--promote', createPack(fx)));
  assert.deepEqual(await json(fx, ['pack', 'backtests', '--cause', 'logging/raw']), { available: true, items: [item] });
  assert.deepEqual(await json(fx, ['pack', 'backtests', '--rule', 'other']), { available: true, items: [] });
  const text = await fx.run(['pack', 'backtests']);
  assert.match(text.stdout, /bt-1 no-console 2026-01-02T10:00:00.000Z passed fp=0\/2 logging\/raw/);
  assert.match(text.stdout, /bt-2 no-console \S+ passed fp=0\/2 promoted/);
  assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '');
});

test('pack synth-rule refuses bad record input before promoting', async (t) => {
  const fx = makeFixture(t);
  const pack = createPack(fx);
  const manifest = () => readFileSync(join(pack, 'svega-pack.json'), 'utf8');
  const before = manifest();
  await refuses(fx, synthArgs(fx, '--promote', pack, '--cause', 'bad cause'), /--cause must be a stable ID/);
  await refuses(fx, synthArgs(fx, '--promote', pack, '--at', 'yesterday'), /--at must be an ISO-8601/);
  const path = defaultBacktestStorePath(fx.stateDir());
  assert.equal(existsSync(path), false);
  mkdirSync(fx.stateDir(), { recursive: true });
  writeFileSync(path, '{"version":2,"items":[]}');
  await refuses(fx, synthArgs(fx, '--promote', pack), /Invalid record store/);
  assert.equal(manifest(), before);
  await refuses(fx, ['pack', 'synth-rule', '--id', 'x', '--pattern', 'x', '--reason', 'x', '--no-record'], /--no-record requires --samples/);
});

test('pack evolution commands accept every synthesizable rule ID', async (t) => {
  const fx = makeFixture(t);
  const pack = createPack(fx);
  for (const id of ['@team/no-console', 'no console', 'ルール']) {
    const synth = await json(fx, synthArgs(fx, '--promote', pack).map((arg) => arg === 'no-console' ? id : arg)) as { promoted: boolean; recorded: { ruleId: string } };
    assert.equal(synth.promoted, true);
    assert.equal(synth.recorded.ruleId, id);
    const listed = await json(fx, ['pack', 'backtests', '--rule', id]) as { items: { ruleId: string; promoted: boolean }[] };
    assert.deepEqual(listed.items.map(({ ruleId, promoted }) => [ruleId, promoted]), [[id, true]]);
    const linked = await json(fx, ['pack', 'record-fix', '--cause', 'logging/raw', '--layer', 'static-rules', '--by', 'alex', '--summary', 'Rule', '--rule', id]) as { ruleId: string };
    assert.equal(linked.ruleId, id);
  }
  assert.match(readFileSync(join(pack, 'svega-pack.json'), 'utf8'), /@team\/no-console/);
});

test('pack record-fix records structural fixes and pack fixes filters them', async (t) => {
  const fx = makeFixture(t);
  const path = defaultStructuralFixStorePath(fx.stateDir());
  const record = ['pack', 'record-fix', '--cause', 'logging/raw', '--by', 'alex', '--summary', 'Logger type'];
  assert.deepEqual(await json(fx, ['pack', 'fixes']), { available: false, items: [] });
  await refuses(fx, record, /--layer is required/);
  await refuses(fx, [...record, '--layer', 'production'], /--layer must be one of design/);
  await refuses(fx, ['pack', 'fixes', '--layer', 'production'], /--layer must be one of design/);
  await refuses(fx, ['pack', 'fixes', '--by', 'alex'], /--by is not valid/);
  await refuses(fx, ['pack', 'backtests', 'extra'], /Unexpected argument: extra/);
  assert.equal(existsSync(path), false);

  const recorded = await json(fx, [...record, '--layer', 'types', '--pr', '12', '--at', '2026-01-02T10:00:00Z']);
  const item = {
    id: 'fix-1', causeId: 'logging/raw', layer: 'types', recordedBy: 'alex', recordedAt: '2026-01-02T10:00:00.000Z',
    summary: 'Logger type', prNumber: 12,
  };
  assert.deepEqual(recorded, item);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 1, items: [item] });
  assert.deepEqual(await json(fx, ['pack', 'fixes', '--layer', 'types', '--cause', 'logging/raw']), { available: true, items: [item] });
  assert.deepEqual(await json(fx, ['pack', 'fixes', '--layer', 'design']), { available: true, items: [] });
  const added = await fx.run([...record, '--layer', 'review']);
  assert.match(added.stdout, /Recorded fix-2 \(review\) for logging\/raw\./);
  assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '');
});

test('pack evolution commands require a Git repository', async (t) => {
  const fx = makeFixture(t);
  const result = await fx.run(['pack', 'fixes'], { cwd: fx.home });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Run svega pack fixes inside a Git repository\./);
});
