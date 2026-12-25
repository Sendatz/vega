import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { answer, recordedGh, requiredCiReply } from './cli-required-ci-reader.test.fixture.js';

export function recoveredLandingGh(branch: string, head: string, trunk: string) {
  const view = (target: string, fields: string) => ['pr', 'view', target, '--json', fields];
  const status = view(branch, 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup');
  const preflight = view('41', 'state,mergedAt,baseRefName,headRefOid,baseRefOid');
  const submission = ['pr', 'merge', '41', '--squash', '--match-head-commit', head];
  const confirmation = view('41', 'state,mergedAt,baseRefName,headRefOid,mergeCommit');
  const landing = view('41', 'state,mergedAt,mergeCommit');
  const open = {
    number: 41, state: 'OPEN', mergedAt: null, mergeCommit: null, baseRefName: 'main', baseRefOid: trunk, headRefOid: head,
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  };
  const landed = { ...open, state: 'MERGED', mergedAt: '2026-01-01T06:00:00.000Z', mergeCommit: { oid: '9'.repeat(40) } };
  const unexpected: (readonly string[])[] = [];
  let merged = false;
  const gh = recordedGh((args) => {
    const asks = (expected: readonly string[]) => isDeepStrictEqual(args, expected);
    if (!merged && (asks(status) || asks(preflight))) return answer(open);
    if (!merged && asks(submission)) {
      merged = true;
      return answer({});
    }
    if (merged && (asks(confirmation) || asks(landing))) return answer(landed);
    const reply = args[0] === 'pr'
      ? { exitCode: 97, stdout: '', stderr: `unexpected pull request operation: ${args.join(' ')}` }
      : requiredCiReply(args, { trunk, head, unreadable: {} });
    if (reply.exitCode !== 0) unexpected.push([...args]);
    return reply;
  });
  return {
    workExecutor: gh.workExecutor,
    heldCalls: [status],
    mergeCalls: [
      status,
      ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'],
      preflight,
      ['api', 'repos/org/repo/branches/main'],
      ['api', 'repos/org/repo/rules/branches/main?per_page=100'],
      ['api', 'graphql'],
      submission,
      confirmation,
      landing,
    ],
    calls: () => {
      assert.deepEqual(unexpected, []);
      return gh.readCalls().map((args) => args[0] === 'api' ? args.slice(0, 2) : args);
    },
  };
}
