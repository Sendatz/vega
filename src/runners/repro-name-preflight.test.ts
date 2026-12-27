import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { assessReproResults } from './repro-results.js';
import { prepareReproSnapshot } from './repro-snapshot.js';

type Input = Parameters<typeof prepareReproSnapshot>[0];

const roles = ['regression', 'acceptance'] as const;
type Role = (typeof roles)[number];

const other = 'returns the other value';
const ranAt = '2026-01-01T00:00:00.000Z';
const broken = 'export const add = (a, b) => a - b;\n';
const fixed = 'export const add = (a, b) => a + b;\n';
const helper = 'export const pair = [1, 2];\n';
const regression = 'import "./helper.mjs";\n';
const acceptance = 'import "../calc.mjs";\n';

const target: Input['target'] = {
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  treeSha: 'c'.repeat(40),
  command: ['node', '--test', 'spec/calc.test.mjs'],
  isolated: true,
};

const ambiguousNames: readonly string[] = [
  ...['b', 't', 'n', 'v', 'f', 'r'].map((letter) => `a\\${letter}z`),
  String.raw`\tab first`,
  String.raw`ends with \n`,
  String.raw`a\\tb`,
  String.raw`C:\temp\Data`,
  String.raw`値 #7 \r を返す`,
  '\ufffd',
  'a\ufffdb',
  'a\ud83cb',
  'a\udf1fb',
  '\udf1f\ud83c',
  '🌟\ud83c🌟',
];

const clearNames: readonly string[] = [
  'keeps the saved value',
  'fix #132',
  'keeps # SKIP text',
  String.raw`keeps \# text`,
  String.raw`keeps \\ pairs`,
  String.raw`C:\Data\Sam`,
  String.raw`\B\T\N\V\F\R`,
  '保存した値 #7 を返す',
  '𠮷野家 🌟',
  '\ud83c\udf1f',
];

const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

function namesFor(role: Role, title: string): Readonly<Record<Role, string>> {
  return role === 'regression'
    ? { regression: title, acceptance: other }
    : { regression: other, acceptance: title };
}

function manifestFor(names: Readonly<Record<Role, string>>) {
  const { baseSha, headSha, command, isolated } = target;
  return {
    version: 1, baseSha, headSha, command, isolated,
    implementation: { path: 'calc.mjs', sha256: sha256(fixed) },
    helper: { path: 'spec/helper.mjs', sha256: sha256(helper) },
    regression: { path: 'spec/calc.test.mjs', sha256: sha256(regression), name: names.regression },
    acceptance: { path: 'spec/signed.test.mjs', sha256: sha256(acceptance), name: names.acceptance },
  };
}

async function prepare(manifest: object) {
  const raw = Buffer.from(JSON.stringify(manifest));
  const { baseSha, headSha, treeSha, command, isolated } = target;
  const digests = { stdoutDigest: sha256('output'), stderrDigest: sha256('') };
  let reads = 0;
  const result = await prepareReproSnapshot({
    manifest: raw,
    approvedSha256: sha256(raw),
    target,
    repro: { command, exitCode: 1, ...digests, baseSha, expectation: 'fail', isolated, durationMs: 1, ranAt },
    gate: {
      baseSha, headSha, treeSha, policyHash: 'policy', summary: 'pass', checks: [], ranAt,
      reproRerun: { exitCode: 0, ...digests },
    },
    acceptanceSource: acceptance,
    read: async (sha) => {
      reads += 1;
      return sha === baseSha
        ? new Map([['calc.mjs', broken], ['spec/helper.mjs', helper], ['spec/calc.test.mjs', regression]])
        : new Map([['calc.mjs', fixed]]);
    },
  });
  return { result, reads };
}

async function holdsUnread(reason: string, manifest: object): Promise<void> {
  assert.deepEqual(await prepare(manifest), { result: { kind: 'hold', reason }, reads: 0 }, JSON.stringify(manifest));
}

test('holds an ambiguous test name in either role before reading sources', async () => {
  for (const title of ambiguousNames) {
    for (const role of roles) await holdsUnread('test-names-ambiguous', manifestFor(namesFor(role, title)));
  }
});

test('prepares sources for names that Node prints distinctly', async () => {
  for (const title of clearNames) {
    for (const role of roles) {
      const { result, reads } = await prepare(manifestFor(namesFor(role, title)));
      assert.equal(result.kind === 'ready' ? result.plan[role].name : result.reason, title);
      assert.equal(reads, 2);
    }
  }
});

test('reports earlier manifest problems before an ambiguous name', async () => {
  const title = String.raw`a\tb`;
  for (const role of roles) {
    const manifest = manifestFor(namesFor(role, title));
    await holdsUnread('manifest-malformed', { ...manifest, version: 2 });
    await holdsUnread('identity-mismatch', { ...manifest, headSha: 'd'.repeat(40) });
    await holdsUnread('command-mismatch', { ...manifest, command: ['node'] });
    await holdsUnread('paths-ambiguous', { ...manifest, helper: { ...manifest.helper, path: 'CALC.mjs' } });
    for (const control of ['\b', '\t', '\n', '\v', '\f', '\r']) {
      const names = { ...namesFor(role, `a${control}b`), [role === 'regression' ? 'acceptance' : 'regression']: title };
      await holdsUnread('file-invalid', manifestFor(names));
    }
  }
  await holdsUnread('test-names-ambiguous', manifestFor({ regression: other, acceptance: other }));
});

test('keeps the separate result reasons for callers without a manifest', () => {
  const reasonFor = (names: Readonly<Record<Role, string>>): string => {
    const result = assessReproResults({ regressionName: names.regression, acceptanceName: names.acceptance });
    return result.kind === 'hold' ? result.reason : result.kind;
  };
  for (const role of roles) {
    for (const title of [...ambiguousNames, 'a\tb']) {
      assert.equal(reasonFor(namesFor(role, title)), 'test names are ambiguous in TAP output', JSON.stringify(title));
    }
    for (const title of clearNames) {
      assert.equal(reasonFor(namesFor(role, title)), 'base run did not show the regression assertion failure', title);
    }
    assert.equal(reasonFor(namesFor(role, 'a\nb')), 'invalid test names');
  }
  assert.equal(reasonFor({ regression: other, acceptance: other }), 'invalid test names');
});

test('holds a file-shaped test name in either role before reading sources', async () => {
  const extensions = ['cjs', 'mjs', 'js', 'cts', 'mts', 'ts', 'jsx', 'tsx'];
  const titles = [
    ...extensions.flatMap((extension) => [`spec/calc.test.${extension}`, `adds numbers in calc.${extension}`]),
    'calc.MJS',
    'Calc.Test.TsX',
    '.js',
    '保存した値.ts',
  ];
  for (const title of titles) {
    for (const role of roles) await holdsUnread('test-names-ambiguous', manifestFor(namesFor(role, title)));
  }
  await holdsUnread('test-names-ambiguous', manifestFor({ regression: 'calc.mjs', acceptance: 'signed.ts' }));
});

test('keeps near-miss file names ready and earlier problems first', async () => {
  const titles = [
    'calc.jsx:4', 'calc.ts.bak', 'calc.json', 'calc.js#123', 'calc.js #123',
    'calc.mjs adds numbers', 'calcjs', 'calc.js.', 'calc.mtsx', 'calc. ts',
  ];
  for (const role of roles) {
    for (const title of titles) {
      const { result, reads } = await prepare(manifestFor(namesFor(role, title)));
      assert.equal(result.kind === 'ready' ? result.plan[role].name : result.reason, title);
      assert.equal(reads, 2);
    }
    const manifest = manifestFor(namesFor(role, 'calc.mjs'));
    await holdsUnread('manifest-malformed', { ...manifest, version: 2 });
    await holdsUnread('identity-mismatch', { ...manifest, headSha: 'd'.repeat(40) });
    await holdsUnread('command-mismatch', { ...manifest, command: ['node'] });
    await holdsUnread('isolation-mismatch', { ...manifest, isolated: false });
    await holdsUnread('paths-ambiguous', { ...manifest, helper: { ...manifest.helper, path: 'CALC.mjs' } });
    for (const title of ['calc\t.mjs', 'calc.mjs ', ' calc.mjs']) {
      await holdsUnread('file-invalid', manifestFor(namesFor(role, title)));
    }
  }
});
