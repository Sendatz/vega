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

test('holds on ambiguous paths or test names', () => {
  const colliding = [
    'calc.mjs', 'CALC.mjs', 'calc.mjs/helper.mjs', 'spec/Calc.test.mjs', 'Spec/helper.mjs',
  ];
  expectAll('paths-ambiguous', colliding.map((path) => ({ helper: { ...helper, path } })));
  expectAll('test-names-ambiguous', [{ acceptance: { ...acceptance, name: regression.name } }]);
});
