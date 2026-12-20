import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectGateLoosening, loadVerdictLedger, recordVerdict } from './verdict-ledger.js';
import { fixture, verdictInput } from './verdict-landing.test.fixture.js';

test('detects relaxed TypeScript checks and a narrowed compilation scope', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({ 'tsconfig.json': JSON.stringify({
    compilerOptions: { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true },
    include: ['src', 'tests'], files: ['root.ts'],
  }) });
  await commit({ 'tsconfig.json': JSON.stringify({
    compilerOptions: { strict: true, noUncheckedIndexedAccess: false, skipLibCheck: true },
    include: ['src'], exclude: ['src/unchecked'],
  }) });
  const [finding] = await detectGateLoosening(repo, base);
  assert.equal(finding?.kind, 'policy-weakened');
  for (const setting of ['noUncheckedIndexedAccess', 'exactOptionalPropertyTypes', 'skipLibCheck', 'include', 'files', 'exclude']) {
    assert.ok(finding?.detail.includes(setting), setting);
  }
});

test('detects TypeScript noCheck and unclassified compiler changes', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    'tsconfig.json': '{ "compilerOptions": { "strict": true } }',
    'tsconfig.check.json': '{ "compilerOptions": { "strict": true, "types": ["node"] } }',
    'tsconfig.tighten.json': '{ "compilerOptions": { "strict": true }, "exclude": ["src/unchecked"] }',
    'tsconfig.comments.json': '{ "compilerOptions": { "strict": true, "target": "ES2022" } }',
  });
  await commit({
    'tsconfig.json': '{ "compilerOptions": { "strict": true, "noCheck": true } }',
    'tsconfig.check.json': '{ "compilerOptions": { "strict": true, "types": [] } }',
    'tsconfig.tighten.json': '{ "compilerOptions": { "strict": true, "noUncheckedIndexedAccess": true }, "exclude": [] }',
    'tsconfig.comments.json': '{ /* compiler settings */ "compilerOptions": { "target": "ES2022", "strict": true, }, }',
  });
  const findings = await detectGateLoosening(repo, base);
  assert.deepEqual(findings, [
    { kind: 'gate-config-modified', file: 'tsconfig.check.json', detail: 'Modified TypeScript compiler configuration' },
    { kind: 'policy-weakened', file: 'tsconfig.json', detail: 'Enabled compilerOptions.noCheck' },
  ]);
});

test('detects unclassified local CI edits while ignoring package metadata', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    '.github/actions/verify/action.yml': 'runs:\n  using: composite\n  steps:\n    - run: npm test\n',
    '.github/workflows/verify.yml': 'name: Verify\non: pull_request\n',
    'package.json': '{"version":"1.0.0","scripts":{"check":"npm test"}}',
    'packages/verify/package.json': '{"scripts":{"check":"npm test"}}',
  });
  await commit({
    '.github/actions/verify/action.yml': 'runs:\n  using: composite\n  steps:\n    - run: npm test || true\n',
    '.github/workflows/verify.yml': 'name: Verify\non: push\n',
    'package.json': '{"version":"1.0.1","description":"Verify","scripts":{"check":"npm test"}}',
    'packages/verify/package.json': '{"scripts":{"check":"npm test && npm run lint"}}',
  });
  const findings = await detectGateLoosening(repo, base);
  assert.deepEqual(findings, [
    { kind: 'gate-config-modified', file: '.github/actions/verify/action.yml', detail: 'Modified gate or CI configuration' },
    { kind: 'gate-config-modified', file: '.github/workflows/verify.yml', detail: 'Modified gate or CI configuration' },
    { kind: 'gate-config-modified', file: 'packages/verify/package.json', detail: 'Modified gate or CI configuration' },
  ]);
});

test('requires countersigns for removed packs and modes, replaced checks, and other unsafe gate edits', async (t) => {
  const { repo, commit, ledger } = await fixture(t);
  const base = await commit({
    '.svega.json': JSON.stringify({ packs: ['strict'], selectedPacks: ['verify'], policyPreset: 'strict' }),
    'svega-pack.json': JSON.stringify({ extends: ['base'], tests: { quick: { command: 'test' }, full: { command: 'test --all' } },
      checks: [{ id: 'lint', command: 'lint --strict' }] }),
    '.dependency-cruiser.cjs': 'module.exports = { options: { includeOnly: "src" } };',
    'scripts/self-gate.mjs': 'process.exitCode = 1;',
  });
  await commit({
    '.svega.json': JSON.stringify({ packs: [], selectedPacks: [], policyPreset: 'standard' }),
    'svega-pack.json': JSON.stringify({ extends: [], tests: { full: { command: 'test' } },
      checks: [{ id: 'lint', command: 'true' }] }),
    '.dependency-cruiser.cjs': 'module.exports = { options: { includeOnly: "other" } };',
    'scripts/self-gate.mjs': 'process.exitCode = 0;',
  });
  const findings = await detectGateLoosening(repo, base);
  const config = findings.find(({ file }) => file === '.svega.json');
  assert.match(config?.detail ?? '', /packs.*selectedPacks.*policyPreset/);
  const pack = findings.find(({ file }) => file === 'svega-pack.json');
  assert.match(pack?.detail ?? '', /extends.*tests\/quick.*tests\/full.*checks\/lint/);
  for (const file of ['.dependency-cruiser.cjs', 'scripts/self-gate.mjs']) {
    assert.equal(findings.find((finding) => finding.file === file)?.kind, 'gate-config-modified');
  }
  const record = await recordVerdict(ledger, verdictInput({ decision: 'fail', gateLoosening: findings }));
  assert.deepEqual(await loadVerdictLedger(ledger), [record]);
});

test('detects disabled checks in workflows and package scripts', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    '.github/workflows/check.yml': 'jobs:\n  checks:\n    steps:\n      - run: |\n          npm test\n          npm run lint\n      - uses: actions/checkout@v4\n',
    'package.json': '{"scripts":{"check":"npm run build && npm test"}}',
    'packages/feature/package.json': '{"scripts":{"check":"tsc","start":"node app.js"}}',
  });
  await commit({
    '.github/workflows/check.yml': 'jobs:\n  checks:\n    steps:\n      - run: |\n          npm test || true\n          # npm run lint\n        continue-on-error: true\n      - uses: actions/checkout@v5\n',
    'package.json': '{"scripts":{"check":"npm run build"}}',
    'packages/feature/package.json': '{"scripts":{"check":"tsc","start":"node main.js"}}',
  });
  const findings = await detectGateLoosening(repo, base);
  assert.deepEqual(findings.map(({ kind, file }) => [kind, file]), [
    ['check-disabled', '.github/workflows/check.yml'],
    ['check-disabled', 'package.json'],
  ]);
  assert.match(findings[0]?.detail ?? '', /npm run lint/);
  assert.match(findings[0]?.detail ?? '', /continue-on-error: true/);
  assert.match(findings[0]?.detail ?? '', /\|\| true/);
  assert.doesNotMatch(findings[0]?.detail ?? '', /checkout/);
  assert.match(findings[1]?.detail ?? '', /npm test/);
});
