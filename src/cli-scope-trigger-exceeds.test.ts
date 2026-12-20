import assert from 'node:assert/strict';
import test from 'node:test';
import { makeCheckedTask } from './cli-scope-trigger.test.fixture.js';

test('task run-checks asks for an AI scope review when the diff exceeds --max-diff-lines', async (t) => {
  const { runChecks, runNext, readItem, readGateArtifact } = await makeCheckedTask(t);

  const json = JSON.parse(await runChecks('--max-diff-lines', '5', '--json'));
  assert.equal(json.scopeReview.action, 'needs-ai-scope-review');
  assert.deepEqual(json.scopeReview.budget.reasons, ['changed lines 7 exceed budget 5']);
  const item = readItem();
  const artifact = readGateArtifact();
  const record = item.gate.scopeReview;
  assert.deepEqual(record, artifact.proof.scopeReview);
  assert.equal(record.changedLineCount, 7);
  assert.equal(record.maxDiffLines, 5);
  assert.deepEqual(
    { baseSha: record.baseSha, headSha: record.headSha, policyHash: record.policyHash },
    { baseSha: item.gate.baseSha, headSha: item.gate.headSha, policyHash: item.gate.policyHash },
  );
  assert.ok(json.kickoff.includes(json.scopeReview.prompt));
  const next = JSON.parse(await runNext('--json'));
  assert.equal(Array.isArray(next), true);
  const action = next.find((entry: { id: string }) => entry.id === 'task-1');
  assert.ok(action.kickoff.includes(json.scopeReview.prompt));
  assert.ok(action.kickoff.includes(item.gate.headSha));
  assert.equal(action.kickoff.split('\n')[0], json.kickoff.split('\n')[0]);

  const text = await runChecks('--max-diff-lines', '5');
  assert.equal((text.match(/Scope review advisory \(diff exceeded 5 lines\):/g) ?? []).length, 1);
  assert.ok(text.includes('Expected result: notes are extended'));
  assert.ok(text.includes('- blob.bin\n- notes.js'));
  assert.ok(text.includes('Return either `approve`') && text.includes('or `split`'));
  assert.ok(text.indexOf('Scope review advisory') < text.lastIndexOf('\nnext: '));
});
