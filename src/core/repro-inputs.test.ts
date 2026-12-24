import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { planReproInputs, type ReproTarget } from './repro-inputs.js';

const target: ReproTarget = {
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  command: ['node', '--test', 'spec/calc.test.mjs', ''],
  isolated: true,
};
const implementation = { path: 'calc.mjs', sha256: '1'.repeat(64) };
const helper = { path: 'spec/helper.mjs', sha256: '2'.repeat(64) };
const regression = { path: 'spec/calc.test.mjs', sha256: '3'.repeat(64), name: 'adds numbers' };
const acceptance = { path: 'spec/signed.test.mjs', sha256: '4'.repeat(64), name: 'adds signed numbers' };
const manifest = { version: 1, ...target, implementation, helper, regression, acceptance };

const digest = (raw: Uint8Array): string => createHash('sha256').update(raw).digest('hex');
const encode = (change: Readonly<Record<string, unknown>> = {}): Buffer => Buffer.from(JSON.stringify({ ...manifest, ...change }));

function outcome(raw: Uint8Array, against: ReproTarget = target): string {
  const result = planReproInputs(raw, digest(raw), against);
  return result.kind === 'hold' ? result.reason : result.kind;
}

function expectAll(reason: string, changes: readonly Readonly<Record<string, unknown>>[]): void {
  for (const change of changes) assert.equal(outcome(encode(change)), reason, JSON.stringify(change));
}

test('returns the approved plan for the exact target', () => {
  const raw = encode();
  assert.deepEqual(planReproInputs(raw, digest(raw), target), { kind: 'ready', plan: manifest });
  const wide = { ...target, baseSha: 'c'.repeat(64), headSha: 'd'.repeat(64), isolated: false };
  assert.equal(outcome(encode({ ...wide }), wide), 'ready');
});

test('holds without a matching operator digest, before parsing', () => {
  const raw = encode();
  assert.deepEqual(planReproInputs(raw, undefined, target), { kind: 'hold', reason: 'approval-missing' });
  for (const pin of ['', digest(raw).toUpperCase(), '0'.repeat(64)]) {
    assert.deepEqual(planReproInputs(raw, pin, target), { kind: 'hold', reason: 'approval-mismatch' });
  }
  const broken = Buffer.from('{broken');
  assert.deepEqual(planReproInputs(broken, digest(raw), target), { kind: 'hold', reason: 'approval-mismatch' });
  assert.equal(outcome(broken), 'manifest-malformed');
});

test('holds on malformed or oversized bytes without throwing', () => {
  const text = encode().toString();
  const malformed = [
    Buffer.from(''),
    Buffer.from('null'),
    Buffer.from('[]'),
    Buffer.from(`\uFEFF${text}`),
    Buffer.from(text.replace('adds numbers', 'adds \u00ff'), 'latin1'),
    Buffer.from(text.replace('{', '{"version":1,')),
    Buffer.from(text.replace('"version":1', '"version":1.0000000000000000001')),
    Buffer.from('['.repeat(65536)),
    Buffer.from(`${'['.repeat(32768)}${']'.repeat(32768)}`),
  ];
  for (const raw of malformed) assert.equal(outcome(raw), 'manifest-malformed');
  assert.equal(outcome(Buffer.from(text.padEnd(65536))), 'ready');
  assert.equal(outcome(Buffer.from(text.padEnd(65537))), 'manifest-too-large');
  expectAll('manifest-malformed', [
    { version: 2 },
    { version: '1' },
    { extra: true },
    { helper: undefined },
    { isolated: 'true' },
  ]);
});

test('holds when identity, command, or isolation differ from the target', () => {
  expectAll('identity-invalid', [
    { baseSha: 'a'.repeat(39) },
    { baseSha: 'A'.repeat(40) },
    { baseSha: '0'.repeat(40) },
    { baseSha: 'a'.repeat(64) },
    { headSha: target.baseSha },
    { headSha: 'HEAD' },
  ]);
  expectAll('identity-mismatch', [{ baseSha: 'c'.repeat(40) }, { headSha: 'c'.repeat(40) }]);
  expectAll('command-invalid', [
    { command: [] },
    { command: [''] },
    { command: 'node --test' },
    { command: ['node', 1] },
    { command: ['node', 'a\0b'] },
  ]);
  expectAll('command-mismatch', [
    { command: target.command.slice(0, -1) },
    { command: [...target.command, ''] },
    { command: ['node', '--test', './spec/calc.test.mjs', ''] },
  ]);
  expectAll('isolation-mismatch', [{ isolated: false }]);
});

test('holds on malformed file entries', () => {
  expectAll('file-invalid', [
    { implementation: { ...implementation, origin: 'head' } },
    { implementation: { path: implementation.path } },
    { helper: { ...helper, sha256: '2'.repeat(63) } },
    { helper: { ...helper, sha256: 'F'.repeat(64) } },
    { helper: { ...helper, name: 'helper' } },
    { regression: { path: regression.path, sha256: regression.sha256 } },
    { regression: { ...regression, name: '' } },
    { regression: { ...regression, name: ' adds' } },
    { acceptance: { ...acceptance, name: 'adds\nnumbers' } },
    { acceptance: { ...acceptance, name: 'adds\u2028numbers' } },
    { acceptance: null },
  ]);
});

test('holds on paths outside the portable .mjs subset', () => {
  const unsafe = [
    '', '/calc.mjs', 'C:/calc.mjs', '../calc.mjs', 'spec/../calc.mjs', './calc.mjs', 'spec//helper.mjs',
    '-calc.mjs', '_calc.mjs', '.mjs', '.hidden/helper.mjs', 'spec\\helper.mjs', 'spec./helper.mjs',
    'calc.js', 'calc.MJS', 'calc.mjs.', 'CON.mjs', 'nul/helper.mjs', 'spec/lpt1.test.mjs', 'a b.mjs',
    'é.mjs', ':(top)calc.mjs',
  ];
  expectAll('file-invalid', unsafe.map((path) => ({ helper: { ...helper, path } })));
});

test('bounds each path and component, both limits inclusive', () => {
  const deep = `${'d'.repeat(255)}/`.repeat(3);
  const accepted = [
    `${deep}e/${'f'.repeat(250)}.mjs`,
    `${'f'.repeat(251)}.mjs`,
    `${'d'.repeat(255)}/h.mjs`,
  ];
  for (const path of accepted) assert.equal(outcome(encode({ helper: { ...helper, path } })), 'ready', path);
  const overlong = [
    `${deep}e/${'f'.repeat(251)}.mjs`,
    `${'f'.repeat(252)}.mjs`,
    `${'d'.repeat(256)}/h.mjs`,
    `${'A/'.repeat(2048)}x.mjs`,
  ];
  expectAll('file-invalid', overlong.map((path) => ({ helper: { ...helper, path } })));
});

test('accepts shared ancestors and holds on collisions below them', () => {
  const shared = `${'Dir/'.repeat(200)}`;
  const nested = {
    implementation: { ...implementation, path: `${shared}calc.mjs` },
    helper: { ...helper, path: `${shared}helper.mjs` },
    regression: { ...regression, path: `${shared}spec/calc.test.mjs` },
    acceptance: { ...acceptance, path: `${shared}spec/signed.test.mjs` },
  };
  assert.equal(outcome(encode(nested)), 'ready');
  const colliding = [
    `${shared}calc.mjs`, `${shared}CALC.mjs`, `${shared}calc.mjs/helper.mjs`,
    `${shared}Spec/helper.mjs`, `d${shared.slice(1)}helper.mjs`,
  ];
  expectAll('paths-ambiguous', colliding.map((path) => ({ ...nested, helper: { ...helper, path } })));
  expectAll('paths-ambiguous', [{ implementation: { ...implementation, path: `${helper.path}/calc.mjs` } }]);
});

test('holds on ambiguous paths or test names', () => {
  const colliding = [
    'calc.mjs', 'CALC.mjs', 'calc.mjs/helper.mjs', 'spec/Calc.test.mjs', 'Spec/helper.mjs',
  ];
  expectAll('paths-ambiguous', colliding.map((path) => ({ helper: { ...helper, path } })));
  expectAll('test-names-ambiguous', [{ acceptance: { ...acceptance, name: regression.name } }]);
});

test('applies the path limit to every role in a deep shared directory', () => {
  const shared = 'd/'.repeat(500);
  const longest = (letter: string): string => `${shared}${letter.repeat(1024 - shared.length - '.mjs'.length)}.mjs`;
  const roles = {
    implementation: { ...implementation, path: longest('i') },
    helper: { ...helper, path: longest('h') },
    regression: { ...regression, path: longest('r') },
    acceptance: { ...acceptance, path: longest('s') },
  };
  const raw = encode(roles);
  assert.deepEqual(planReproInputs(raw, digest(raw), target), { kind: 'ready', plan: { ...manifest, ...roles } });
  for (const [role, entry] of Object.entries(roles)) {
    const path = `${entry.path.slice(0, -'.mjs'.length)}x.mjs`;
    expectAll('file-invalid', [{ ...roles, [role]: { ...entry, path } }]);
  }
  expectAll('file-invalid', [{ helper: { ...helper, path: `${'a/'.repeat(31000)}x.mjs` } }]);
  assert.equal(outcome(raw), 'ready');
});
