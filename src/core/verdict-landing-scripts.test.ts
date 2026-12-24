import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeDeltaFingerprint, computeGitPatchId, detectGateLoosening } from './verdict-ledger.js';
import { fixture } from './verdict-landing.test.fixture.js';

test('treats replacing a runnable test with a skipped test as removal', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({ 'lib.test.ts': "it('important', () => {});\n" });
  await commit({ 'lib.test.ts': "it.skip('important', () => {});\n" });
  const [finding] = await detectGateLoosening(repo, base);
  assert.equal(finding?.kind, 'deleted-test');
  assert.match(finding?.detail ?? '', /important/);
});

test('detects tests disabled by suites, modifiers, options, and runtime skips', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({ 'lib.test.ts': [
    "describe('group', () => { test('enclosed', () => {}); });",
    "suite('suite group', () => { it('suite member', () => {}); });",
    "describe('focused group', () => { test('focused child', () => {}); });",
    "test('focused', () => {});",
    "it('other focus', () => {});",
    "test('future', () => {});",
    "it('other future', () => {});",
    "test('skip option', {}, () => {});",
    "it('todo option', {}, () => {});",
    "test('runtime skip', (t) => {});",
    "test('context skip', (context) => {});",
  ].join('\n') });
  await commit({ 'lib.test.ts': [
    "describe.skip('group', () => { test('enclosed', () => {}); });",
    "suite.skip('suite group', () => { it('suite member', () => {}); });",
    "describe.only('focused group', () => { test('focused child', () => {}); });",
    "test.only('focused', () => {});",
    "it.only('other focus', () => {});",
    "test.todo('future', () => {});",
    "it.todo('other future', () => {});",
    "test('skip option', { skip: true }, () => {});",
    "it('todo option', { todo: true }, () => {});",
    "test('runtime skip', (t) => { t.skip(); });",
    "test('context skip', (context) => { context.skip(); });",
  ].join('\n') });
  const [finding] = await detectGateLoosening(repo, base);
  assert.equal(finding?.kind, 'deleted-test');
  for (const name of ['enclosed', 'suite member', 'focused child', 'focused', 'other focus', 'future', 'other future',
    'skip option', 'todo option', 'runtime skip', 'context skip']) {
    assert.ok(finding?.detail.includes(name), name);
  }
});

test('detects runnable tests disabled by a textual skip or todo reason', async (t) => {
  const { repo, commit } = await fixture(t);
  const options = [
    "{ skip: 'why' }", "{ todo: '' }", "{ 'skip': \"why\" }", '{ todo: `why` }', '{ skip: `why ${reason}` }',
    "{ skip: ('why' as string) }", "{ todo: 'why' satisfies string }", "{ skip: <string>'why' }",
    "{ todo: 'why'! }", '{ skip: true as const }', '{ todo: (true) }',
  ];
  const source = (values: string[]): string => [
    ...values.map((value, index) => `test('case-${index}', ${value}, () => {});`),
    `describe('group', ${values[0]}, () => { it('suite-member', () => {}); });`,
  ].join('\n');
  const base = await commit({ 'lib.test.ts': source(options.map(() => '{}')) });
  await commit({ 'lib.test.ts': source(options) });
  const [finding] = await detectGateLoosening(repo, base);
  assert.equal(finding?.kind, 'deleted-test');
  for (const name of [...options.map((_, index) => `case-${index}`), 'suite-member']) {
    assert.ok(finding?.detail.includes(name), name);
  }
});

test('ignores options without evidence of disabling and unchanged textual skips', async (t) => {
  const { repo, commit } = await fixture(t);
  const source = (values: string[]): string => [
    "test('already skipped', { skip: 'why' }, () => {});",
    ...values.map((value, index) => `test('case-${index}', ${value}, () => {});`),
  ].join('\n');
  const options = [
    '{ skip: false }', '{ todo: undefined }', '{ skip: false as const }', "{ reason: 'why' }",
    "{ skip: process.platform === 'win32' }", '{ todo: reason }', "{ skip: flag ? 'why' : false }",
  ];
  const base = await commit({ 'lib.test.ts': source(options.map(() => '{}')) });
  await commit({ 'lib.test.ts': source(options) });
  assert.deepEqual(await detectGateLoosening(repo, base), []);
});

test('detects changes to npm scripts delegated from package.json check while ignoring metadata', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.0',
      scripts: { check: 'npm run lint && npm test', lint: 'tsc --noEmit', test: 'node --test', dev: 'node index.js' },
    }),
  });
  await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1',
      scripts: { check: 'npm run lint && npm test', lint: 'tsc --noEmit', test: 'node --test', dev: 'node index.js --watch' },
    }),
  });
  assert.deepEqual(await detectGateLoosening(repo, base), []);

  await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1',
      scripts: { check: 'npm run lint && npm test', lint: 'echo ok', test: 'node --test', dev: 'node index.js --watch' },
    }),
  });
  const findings = await detectGateLoosening(repo, base);
  assert.ok(findings.length > 0);
  assert.equal(findings[0]?.file, 'package.json');

  const quotedBase = await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1',
      scripts: { check: 'npm run-script "lint:all" && npm run t', 'lint:all': 'tsc --noEmit', t: 'node --test' },
    }),
  });
  await commit({
    'packages/app/package.json': JSON.stringify({ name: 'app', version: '1.0.0', scripts: { dev: 'node index.js' } }),
  });
  assert.deepEqual(await detectGateLoosening(repo, quotedBase), []);
  await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1',
      scripts: { check: 'npm run-script "lint:all" && npm run t', 'lint:all': 'echo ok', t: 'node --test' },
    }),
  });
  assert.ok((await detectGateLoosening(repo, quotedBase)).some(({ file }) => file === 'package.json'));
  const literalTBase = await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1',
      scripts: { check: "npm run 't'", t: 'node --test' },
    }),
  });
  await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1',
      scripts: { check: "npm run 't'", t: 'echo skip' },
    }),
  });
  assert.ok((await detectGateLoosening(repo, literalTBase)).some(({ file }) => file === 'package.json'));
});

test('includes binary changes in both the stable patch ID and the delta fingerprint', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({ 'sample.bin': '\x00base\x01' });
  await commit({ 'sample.bin': '\x00first\x01' });
  const first = await computeGitPatchId(repo, base);
  const firstFingerprint = await computeDeltaFingerprint(repo, base);
  await commit({ 'sample.bin': '\x00second\x01' });
  const second = await computeGitPatchId(repo, base);
  assert.match(first, /^[a-f0-9]{40}$/);
  assert.match(second, /^[a-f0-9]{40}$/);
  assert.notEqual(first, second);
  assert.notEqual(await computeDeltaFingerprint(repo, base), firstFingerprint);
});
