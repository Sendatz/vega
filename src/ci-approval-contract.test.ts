import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dependencyCruiserConfigs, playwrightConfigs } from './core/stack-detector.js';
import { computeConfigHash } from './core/trust.js';

const contract: Record<string, unknown> = await import(new URL('../scripts/ci-approval-contract.mjs', import.meta.url).href);

function exportedFunction(name: string) {
  const fn = contract[name];
  assert.ok(typeof fn === 'function', name);
  return (...args: unknown[]): unknown => fn(...args);
}

const executableConfigDigest = exportedFunction('executableConfigDigest');
const sha256Text = exportedFunction('sha256Text');
const overlayText = ' { "version": 1 }\r\n';

test('CI enumerates the overlay and executable files in repository trust order', () => {
  assert.deepEqual(contract.executableInputNames, ['.svega.json', ...dependencyCruiserConfigs, ...playwrightConfigs]);
});

test('without executables, CI hashes the exact overlay text or an empty string', () => {
  assert.equal(executableConfigDigest({ inputs: [] }), computeConfigHash(''));
  assert.equal(executableConfigDigest({ overlayText, inputs: [] }), computeConfigHash(overlayText));
  assert.notEqual(executableConfigDigest({ overlayText, inputs: [] }), computeConfigHash(overlayText.trim()));
});

test('a config alone uses the null overlay marker and hashes the file as text', () => {
  const path = playwrightConfigs[0];
  const text = 'throw new Error("must not execute");\n';
  const sha256 = sha256Text(text);
  assert.equal(sha256, computeConfigHash(text));
  const inputs = [{ path, sha256 }];
  assert.equal(executableConfigDigest({ inputs }), computeConfigHash([null, [[path, sha256]]]));
  assert.equal(executableConfigDigest({ inputs, overlayText: '' }), computeConfigHash(['', [[path, sha256]]]));
});

test('an approval binds the raw overlay and each executable path, position and byte', () => {
  const first = { path: dependencyCruiserConfigs[0], sha256: computeConfigHash('export default {};\n') };
  const second = { path: playwrightConfigs[0], sha256: computeConfigHash('export default { retries: 1 };\n') };
  const inputs = [first, second];
  const expected = computeConfigHash([overlayText, [[first.path, first.sha256], [second.path, second.sha256]]]);
  assert.equal(executableConfigDigest({ overlayText, inputs }), expected);
  assert.notEqual(executableConfigDigest({ overlayText: overlayText.trim(), inputs }), expected);
  assert.notEqual(executableConfigDigest({ overlayText, inputs: [second, first] }), expected);
  const renamed = { ...first, path: dependencyCruiserConfigs[1] };
  const changed = { ...first, sha256: sha256Text('export default {};') };
  assert.notEqual(executableConfigDigest({ overlayText, inputs: [renamed, second] }), expected);
  assert.notEqual(executableConfigDigest({ overlayText, inputs: [changed, second] }), expected);
});

test('canonical digests match trust for nested keys and preserve array order', () => {
  const canonicalDigest = exportedFunction('canonicalDigest');
  const expected = computeConfigHash({ a: { 10: false, 2: true }, z: [{ a: null, b: 'value' }, 1] });
  assert.equal(canonicalDigest({ z: [{ b: 'value', a: null }, 1], a: { 2: true, 10: false } }), expected);
  assert.notEqual(canonicalDigest({ z: [1, { b: 'value', a: null }], a: { 2: true, 10: false } }), expected);
});

test('digest and commit identifiers require the exact lowercase hexadecimal shape', () => {
  const requireSha = exportedFunction('requireSha');
  for (const [validator, length] of [['isSha256', 64], ['isCommitSha', 40]] as const) {
    const accepts = exportedFunction(validator);
    const valid = 'a1'.repeat(length / 2);
    assert.equal(accepts(valid), true);
    assert.equal(requireSha(valid, 'digest', length), valid);
    for (const invalid of [valid.toUpperCase(), valid.slice(1), valid + '0', 'g'.repeat(length), null]) {
      assert.equal(accepts(invalid), false);
      assert.throws(() => requireSha(invalid, 'digest', length));
    }
  }
});

test('repository names require one owner and one repository component', () => {
  const repositoryParts = exportedFunction('repositoryParts');
  assert.deepEqual(repositoryParts('Team-1/repo_v2.test'), ['Team-1', 'repo_v2.test']);
  for (const invalid of [undefined, '', 'repo', '/repo', 'owner/', 'owner/sub/repo', 'owner/bad name']) {
    assert.throws(() => repositoryParts(invalid));
  }
});

test('approval artifact names identify the pull request, head commit, run and attempt', () => {
  const approvalArtifactName = exportedFunction('approvalArtifactName');
  const headSha = 'ab'.repeat(20);
  assert.equal(approvalArtifactName({ pullRequestNumber: 41, headSha, runId: 987, runAttempt: 2 }),
    `svega-executable-config-approval-pr-41-head-${headSha}-run-987-attempt-2`);
});
