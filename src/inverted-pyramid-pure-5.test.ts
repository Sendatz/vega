import assert from 'node:assert/strict';
import { realpathSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { resolveRepoStateDir } from './core/cache.js';
import { defaultVerdictLedgerPath, loadVerdictLedger } from './core/verdict-ledger.js';
import { fixture, recordArgs } from './inverted-pyramid.test.fixture.js';
import { tryExecFixtureGitSync } from './core/git-paths.test.fixture.js';

test('signed verdicts and countersigns enforce separate keys and reject tampering in the ledger', async (t) => {
  const { env, git, cli, json, commit } = fixture(t, { execGit: tryExecFixtureGitSync });
  env.SVEGA_VERIFIER_SIGNING_KEY = 'verifier-secret';
  env.SVEGA_AUTHORIZED_VERIFIERS = ' review-bot, reviewer ';
  env.SVEGA_AUTHORIZED_ROOTS = ' release-bot, root ';
  env.SVEGA_REQUIRE_SIGNED_RECEIPTS = 'true';
  commit('unit.test.js', 'test("regression", () => {});\n', 'Add regression coverage');
  git('switch', '-qc', 'topic');
  git('rm', '-q', 'unit.test.js');
  git('commit', '-qm', 'Remove obsolete test');
  const record = [...recordArgs('12'), '--run-id', 'review-12'];

  const sign = ['verdict', 'countersign', '--current', '--pr', '12', '--owner', 'builder', '--reason', 'Obsolete behavior', '--proof', 'review/12'];
  const missingRootKey = await cli(...sign, '--by', 'root');
  assert.equal(missingRootKey.status, 1, missingRootKey.stdout);
  assert.match(missingRootKey.stderr, /root signing key/i);

  env.SVEGA_ROOT_SIGNING_KEY = 'root-secret';
  const unauthorized = await cli(...sign, '--by', 'stranger');
  assert.equal(unauthorized.status, 1, unauthorized.stdout);
  assert.match(unauthorized.stderr, /authorized Root/i);
  const selfSigned = await cli(...sign, '--by', 'builder');
  assert.equal(selfSigned.status, 1, selfSigned.stdout);
  assert.deepEqual(await json(['verdict', 'list']), []);
  await json([...sign, '--by', 'root']);
  assert.partialDeepStrictEqual(await json(record), { decision: 'pass', runId: 'review-12', countersign: { signedBy: 'root' } });
  const check = ['verdict', 'check', '--pr', '12'];
  assert.partialDeepStrictEqual(await json(check), { valid: true });

  const repoCommonDir = realpathSync(git('rev-parse', '--path-format=absolute', '--git-common-dir'));
  const ledger = defaultVerdictLedgerPath({ evidenceDir: resolveRepoStateDir(repoCommonDir, env) });
  const [receipt] = await loadVerdictLedger(ledger);
  assert.ok(receipt?.signature && receipt.countersign?.signature);
  const invalid = '0'.repeat(64);
  writeFileSync(ledger, JSON.stringify([{ ...receipt, summary: 'Tampered claim' }]));
  assert.partialDeepStrictEqual(await json(check, 1), { valid: false });
  writeFileSync(ledger, JSON.stringify([{ ...receipt, signature: invalid }]));
  assert.partialDeepStrictEqual(await json(check, 1), { valid: false, reason: 'Verdict: Receipt signature is missing or invalid.' });
  writeFileSync(ledger, JSON.stringify([{ ...receipt, countersign: { ...receipt.countersign, signature: invalid } }]));
  assert.partialDeepStrictEqual(await json(check, 1), { valid: false, reason: 'Countersign: Receipt signature is missing or invalid.' });

  const rejectedRecord = recordArgs('13');
  await json([...rejectedRecord, '--decision', 'fail']);
  await json(['verdict', 'countersign', '--current', '--pr', '13', '--owner', 'builder', '--by', 'root', '--reason', 'Obsolete behavior', '--proof', 'review/13']);
  const repeated = await cli(...rejectedRecord);
  assert.equal(repeated.status, 1, repeated.stdout);
  assert.match(repeated.stderr, /already rejected/i);
});
