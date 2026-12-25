import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewed, SPELLINGS } from './cli-pr-preview-ci.test.fixture.js';

test('full previews never advise a merge for a PR reference that is not a positive safe decimal', async (t) => {
  const { fx, gh } = await reviewed(t, '42abc');
  for (const prRef of ['0', '1e3', '9007199254740993', 'topic']) {
    const record = await fx.run(['verdict', 'record', '--pr', prRef, '--owner', 'builder', '--verifier', 'reviewer',
      '--decision', 'pass', '--summary', 'Verified expected result', '--evidence', 'Value checked at the committed head']);
    assert.equal(record.code, 0, record.stderr);
  }
  for (const prRef of ['42abc', '0', '1e3', '9007199254740993', 'topic']) {
    for (const spelling of SPELLINGS) {
      const label = `${prRef}: ${spelling.join(' ')}`;
      const options = gh.options({});
      const json = await fx.run([...spelling, '--pr', prRef, '--json'], options);
      assert.equal(json.code, 1, `${label}: ${json.stdout}${json.stderr}`);
      assert.partialDeepStrictEqual(JSON.parse(json.stdout), { action: 'hold-required-ci', hold: { kind: 'ci-unreadable' } });
      const text = await fx.run([...spelling, '--pr', prRef], options);
      assert.equal(text.code, 1, label);
      assert.doesNotMatch(text.stdout, /Trunk impact: merge/, label);
      assert.deepEqual(gh.calls(), [], label);
    }
  }
});
