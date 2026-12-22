import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tryCommitAllLooseSync, tryReadLooseCommitTreeSync } from './core/git.js';
import { fixture } from './inverted-pyramid.test.fixture.js';
import { missionTestBinary } from './mission-exercise.test.fixture.js';

test('verdict record imports an approved mission without re-entering its evidence', async (t) => {
  let proofBin = '';
  const main = fixture(t, {
    commandExecutor: async (spec) => {
      if (spec.command === proofBin) {
        const ok = statSync(join(spec.cwd, '.git'), { throwIfNoEntry: false })?.isFile() === true
          && statSync(join(spec.cwd, 'result.txt'), { throwIfNoEntry: false })?.isFile() === true
          && readFileSync(join(spec.cwd, 'result.txt'), 'utf8') === 'Verified result\n';
        return {
          exitCode: ok ? 0 : 1,
          stdout: `${[
            'TAP version 13',
            '# Subtest: Built-in test ran',
            `${ok ? 'ok' : 'not ok'} 1 - Built-in test ran`,
            '  ---',
            '  duration_ms: 0.1',
            "  type: 'test'",
            ...(ok ? [] : ["  code: 'ERR_ASSERTION'", "  error: 'ERR_ASSERTION'"]),
            '  ...',
            '1..1',
            '# tests 1',
            '# suites 0',
            `# pass ${ok ? 1 : 0}`,
            `# fail ${ok ? 0 : 1}`,
            '# cancelled 0',
            '# skipped 0',
            '# todo 0',
            '# duration_ms 1.0',
          ].join('\n')}\n`,
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: '', stderr: `unexpected command: ${spec.command}` };
    },
  });
  proofBin = missionTestBinary(main.root, 'result.txt', 'Verified result\n');
  mkdirSync(join(main.root, 'home', '.claude'), { recursive: true });
  mkdirSync(join(main.root, 'home', '.codex'), { recursive: true });
  main.git('switch', '-qc', 'stack-parent');
  const baseSha = main.commit('parent.txt', 'Parent\n', 'Stack parent');
  const jobId = 'mission-proof';
  const prepared = await main.json(['mission', 'prepare', '--prompt', 'Add the result', '--job-id', jobId,
    '--test-mode', 'unit', '--builder', 'claude', '--verifier', 'codex']);
  assert.ok(prepared && typeof prepared === 'object' && 'runId' in prepared && typeof prepared.runId === 'string'
    && 'jobs' in prepared && Array.isArray(prepared.jobs));
  const { runId } = prepared;
  const job: unknown = prepared.jobs[0];
  assert.ok(job && typeof job === 'object' && 'worktreePath' in job && typeof job.worktreePath === 'string'
    && 'branchName' in job && typeof job.branchName === 'string');

  writeFileSync(join(job.worktreePath, 'result.txt'), 'Verified result\n');
  const gate = await main.json(['mission', 'gate', runId, jobId, '--svega-bin', proofBin]);
  assert.partialDeepStrictEqual(gate, { status: 'pass', checks: [{ id: 'check', status: 'pass' }, { id: 'test', status: 'pass' }] });
  assert.ok(gate && typeof gate === 'object' && 'treeSha' in gate && typeof gate.treeSha === 'string');
  const importVerdict = ['verdict', 'record', '--from-mission', runId, '--job-id', jobId, '--pr', '77'];
  const unfinalized = await main.cli(...importVerdict);
  assert.equal(unfinalized.status, 1, unfinalized.stdout);
  assert.match(unfinalized.stderr, /Mission job is not finalized/);
  const summary = 'Read the result file and confirmed its contents.';
  const finalize = ['mission', 'finalize', runId, jobId, '--verdict', 'approve', '--summary', summary, '--owner', 'alice'];
  const selfApproval = await main.cli(...finalize, '--verifier', 'alice');
  assert.equal(selfApproval.status, 1, selfApproval.stdout);
  assert.match(selfApproval.stderr, /Mission approval requires an independent verifier distinct from the builder/);
  assert.partialDeepStrictEqual(await main.json([...finalize, '--verifier', 'bob']), { verdict: 'approve' });

  const candidate = main.checkout(join(main.root, 'candidate'));
  main.git('worktree', 'add', '-q', '--detach', candidate.cwd, job.branchName);
  const headSha = candidate.git('rev-parse', 'HEAD');
  assert.ok(tryCommitAllLooseSync(candidate.cwd, { message: 'Same candidate tree', allowEmpty: true }));
  await candidate.json([...importVerdict, '--model', 'reviewer']);
  assert.partialDeepStrictEqual(await main.json(['fleet', 'metrics']), { totalEstimatedCostUsd: 0, measuredVerdictCount: 0 });
  const measuredImport = [...importVerdict, '--model', 'reviewer', '--cost', '1.5'];
  await candidate.json([...importVerdict, '--cost', '1.5']);
  assert.partialDeepStrictEqual(await main.json(['fleet', 'metrics']), {
    totalEstimatedCostUsd: 1.5, measuredVerdictCount: 1, byModel: { reviewer: { runs: 1, totalCostUsd: 1.5 } },
  });
  await candidate.json([...importVerdict, '--model', 'reviewer', '--cost', '0']);
  assert.partialDeepStrictEqual(await main.json(['fleet', 'metrics']), { totalEstimatedCostUsd: 0, measuredVerdictCount: 1 });
  const record = await candidate.json(measuredImport);
  assert.partialDeepStrictEqual(await main.json(['fleet', 'metrics']), { totalEstimatedCostUsd: 1.5, measuredVerdictCount: 1 });
  assert.partialDeepStrictEqual(record, {
    prRef: '77', ownerId: 'claude', verifierId: 'codex', baseSha, headSha, decision: 'pass', summary,
    runId: `mission:${runId}:${jobId}`,
    gateSummary: 'Passed checks: check, test', liveEvidence: [`mission:${runId}/${jobId}`, `tree:${gate.treeSha}`, 'gate:check', 'gate:test'],
  });
  assert.deepEqual(await main.json(['verdict', 'list']), [record]);

  const reject = async (reason: RegExp, ...options: string[]) => {
    const result = await candidate.cli(...importVerdict, ...options);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, reason);
  };
  await reject(/does not match the gated mission base/, '--base', 'main');
  await reject(/does not match the finalized mission commit/, '--head', 'HEAD');
  const overridden = await candidate.json([...importVerdict, '--head', 'HEAD^', '--base', 'stack-parent', '--owner', 'builder-override',
    '--verifier', 'reviewer-override', '--decision', 'pass-notes', '--summary', 'Verified the update',
    '--gate-summary', 'Reran the checks', '--evidence', 'Read the updated result', '--run-id', 'manual-review']);
  assert.partialDeepStrictEqual(overridden, {
    baseSha, headSha, ownerId: 'builder-override', verifierId: 'reviewer-override', runId: 'manual-review',
    decision: 'pass-notes', summary: 'Verified the update', gateSummary: 'Reran the checks', liveEvidence: ['Read the updated result'],
  });
  const movedImport = importVerdict.slice(0, -1).concat('78');
  const moved = await candidate.json([...movedImport, '--run-id', 'new-pr-review', '--evidence', 'Verified the result on the replacement PR',
    '--cost', '2.5']);
  assert.partialDeepStrictEqual(moved, { prRef: '78', runId: 'new-pr-review' });
  const measured = await main.json(['fleet', 'metrics']);
  assert.partialDeepStrictEqual(measured, {
    totalEstimatedCostUsd: 2.5, measuredVerdictCount: 1, byModel: { reviewer: { runs: 1, totalCostUsd: 2.5 } },
  });
  const replayed = await candidate.json(importVerdict);
  assert.deepEqual(await main.json(['fleet', 'metrics']), measured);
  const gatePath = join(main.cache, 'runs', runId, 'job-1', 'gate.json');
  writeFileSync(gatePath, JSON.stringify({ ...gate, treeSha: tryReadLooseCommitTreeSync(candidate.cwd, baseSha) }));
  await reject(/does not match the gated mission tree/, '--evidence', 'Read the verified result');
  writeFileSync(gatePath, JSON.stringify(gate));
  const newHead = candidate.commit('result.txt', 'Updated result\n', 'Update the candidate after approval');
  await reject(/Checked-out worktree differs/);
  await reject(/does not match the finalized mission commit/, '--head', newHead, '--evidence', 'Read the updated result');
  assert.deepEqual(await main.json(['verdict', 'list']), [moved, replayed]);
});
