import assert from 'node:assert/strict';
import test from 'node:test';
import { readAllocationEvidence } from './post-merge-allocation.js';
import type { Gh } from './cli-post-merge.js';

const sha = 'ab'.repeat(20);
const repository = 'Test-Org/repo.v2_1';
const input = {
  repository,
  mergeCommitSha: sha,
  name: 'build',
  checkRunId: 42,
  detailsUrl: 'https://github.com/Test-Org/repo.v2_1/actions/runs/51/job/987',
};
const job = {
  id: 987,
  run_id: 51,
  run_attempt: 2,
  name: 'build',
  head_sha: sha,
  status: 'completed',
  conclusion: 'cancelled',
  check_run_url: 'https://api.github.com/repos/Test-Org/repo.v2_1/check-runs/42',
  steps: [],
  runner_id: 0,
  runner_name: '',
};
const marker = {
  path: '.github',
  annotation_level: 'failure',
  message: 'The job was not acquired by Runner of type hosted even after multiple attempts',
};
const jobArgs = ['api', 'repos/Test-Org/repo.v2_1/actions/jobs/987'];
const annotationArgs = ['api', '--paginate', '--slurp', 'repos/Test-Org/repo.v2_1/check-runs/42/annotations?per_page=100'];

function github(...responses: (string | Error)[]) {
  const calls: string[][] = [];
  const gh: Gh = async (...args) => {
    calls.push(args);
    const response = responses.shift();
    if (response === undefined) throw new Error('Unexpected GitHub call');
    if (response instanceof Error) throw response;
    return response;
  };
  return { gh, calls };
}

test('a validated cancelled job reads its annotation through exact injected calls', async () => {
  const { gh, calls } = github(JSON.stringify(job), JSON.stringify([[marker]]));
  assert.deepEqual(await readAllocationEvidence(gh, input), {
    name: 'build', attempt: 2, status: 'completed', conclusion: 'cancelled', stepCount: 0, allocationNotice: true,
  });
  assert.deepEqual(calls, [jobArgs, annotationArgs]);
});

test('a fully read annotation page without the marker proves absence', async () => {
  const { gh } = github(JSON.stringify(job), JSON.stringify([[{ path: 'src/a.ts', annotation_level: 'warning', message: 'notice' }]]));
  assert.equal((await readAllocationEvidence(gh, input))?.allocationNotice, false);
});

test('unavailable or malformed annotations retain valid job evidence as unknown', async () => {
  for (const response of [new Error('unavailable'), '{', '[]', '[{}]', '[[null]]', '[[{}]]', JSON.stringify([[marker, null]])]) {
    const { gh } = github(JSON.stringify(job), response);
    assert.equal((await readAllocationEvidence(gh, input))?.allocationNotice, null);
  }
});

test('a second valid page is searched for the exact allocation marker', async () => {
  const { gh } = github(JSON.stringify(job), JSON.stringify([[{ ...marker, message: 'other' }], [marker]]));
  assert.equal((await readAllocationEvidence(gh, input))?.allocationNotice, true);
});

test('a job with steps or assigned runner evidence has no allocation notice', async () => {
  for (const assigned of [{ steps: [{}] }, { runner_id: 17 }, { runner_name: 'hosted' }]) {
    const { gh, calls } = github(JSON.stringify({ ...job, ...assigned }));
    assert.equal((await readAllocationEvidence(gh, input))?.allocationNotice, false);
    assert.deepEqual(calls, [jobArgs]);
  }
  for (const runner of [{ runner_id: null, runner_name: null }, { runner_id: 0, runner_name: null }]) {
    const { gh } = github(JSON.stringify({ ...job, ...runner }), JSON.stringify([[]]));
    assert.equal((await readAllocationEvidence(gh, input))?.allocationNotice, false);
  }
  for (const runner of [{ runner_id: undefined, runner_name: undefined }, { runner_id: -1, runner_name: '' }]) {
    const { gh, calls } = github(JSON.stringify({ ...job, ...runner }));
    assert.equal((await readAllocationEvidence(gh, input))?.allocationNotice, null);
    assert.deepEqual(calls, [jobArgs]);
  }
});

test('input URL aliases, delimiters, controls, invalid repository and noncanonical SHA cause no calls', async () => {
  const invalidUrls = [
    'https://evil.example/Test-Org/repo.v2_1/actions/runs/51/job/987',
    'https://github.com/Test-Org/repo.v2_1/actions/runs/51/job/987?x=1',
    'https://github.com/Test-Org/repo.v2_1/actions/runs/51/job/987#x',
    'https://github.com/Test-Org/repo.v2_1/actions/runs/051/job/987',
    'https://github.com/Test-Org/repo.v2_1/actions/runs/51/../job/987',
    'https://github.com/Test-Org/repo.v2_1/actions/runs/51/job/987/extra',
    'https://github.com/Test-Org/repo.v2_1/actions/runs/9007199254740992/job/987',
    'https://github.com/Test-Org/repo.v2_1/actions/runs/51/attempts/0/job/987',
  ];
  for (const detailsUrl of invalidUrls) {
    const { gh, calls } = github();
    assert.equal(await readAllocationEvidence(gh, { ...input, detailsUrl }), undefined);
    assert.deepEqual(calls, [], detailsUrl);
  }
  for (const patch of [
    { repository: 'bad/../repo' }, { repository: 'bad/repo\n' }, { name: '' }, { name: ' \t' },
    { name: 'build\n' }, { mergeCommitSha: sha.toUpperCase() }, { mergeCommitSha: `${sha}\n` }, { mergeCommitSha: '0'.repeat(40) },
    { checkRunId: 0 }, { checkRunId: 1.5 }, { detailsUrl: input.detailsUrl + '\n' },
  ]) {
    const { gh, calls } = github();
    assert.equal(await readAllocationEvidence(gh, { ...input, ...patch }), undefined);
    assert.deepEqual(calls, []);
  }
});

test('URL attempt and every job identity binding must match', async () => {
  const attemptInput = { ...input, detailsUrl: `${input.detailsUrl.replace('/job/987', '/attempts/2/job/987')}` };
  for (const patch of [
    { id: 988 }, { run_id: 52 }, { name: 'other' }, { head_sha: 'cd'.repeat(20) },
    { status: 'in_progress' }, { conclusion: 'failure' },
    { check_run_url: 'https://api.github.com/repos/Test-Org/repo.v2_1/check-runs/43' },
    { check_run_url: 'https://api.github.com/repos/Test-Org/repo.v2_1/check-runs/42\n' },
    { check_run_url: 'https://API.github.com/repos/Test-Org/repo.v2_1/check-runs/42' },
  ]) {
    const { gh, calls } = github(JSON.stringify({ ...job, ...patch }));
    assert.equal(await readAllocationEvidence(gh, input), undefined);
    assert.deepEqual(calls, [jobArgs]);
  }
  const { gh, calls } = github(JSON.stringify(job), JSON.stringify([[], [marker]]));
  assert.equal((await readAllocationEvidence(gh, attemptInput))?.allocationNotice, true);
  assert.deepEqual(calls, [jobArgs, annotationArgs]);
  const mismatch = github(JSON.stringify({ ...job, run_attempt: 3 }));
  assert.equal(await readAllocationEvidence(mismatch.gh, attemptInput), undefined);
  assert.deepEqual(mismatch.calls, [jobArgs]);
  const caseVariant = github(
    JSON.stringify({ ...job, check_run_url: 'https://api.github.com/repos/test-org/REPO.V2_1/check-runs/42' }),
    JSON.stringify([[]]),
  );
  assert.equal((await readAllocationEvidence(caseVariant.gh, input))?.allocationNotice, false);
});

test('returned repository identity rejects Unicode case-fold aliases', async () => {
  const aliasInput = {
    ...input,
    repository: 'kit/pkg',
    detailsUrl: 'https://github.com/kit/pkg/actions/runs/51/job/987',
  };
  const aliasJobArgs = ['api', 'repos/kit/pkg/actions/jobs/987'];
  for (const repository of [
    'KIT/PKG',
    'kit/pKg',
  ]) {
    const { gh, calls } = github(JSON.stringify({
      ...job,
      check_run_url: `https://api.github.com/repos/${repository}/check-runs/42`,
    }));
    assert.equal(await readAllocationEvidence(gh, aliasInput), undefined);
    assert.deepEqual(calls, [aliasJobArgs]);
  }
});

test('C1 controls in check names are rejected before calls while international names remain valid', async () => {
  for (const name of ['build\u0080', 'build\u009f']) {
    const { gh, calls } = github();
    assert.equal(await readAllocationEvidence(gh, { ...input, name }), undefined);
    assert.deepEqual(calls, []);
  }

  const internationalName = '構築';
  const { gh, calls } = github(
    JSON.stringify({ ...job, name: internationalName }), JSON.stringify([[]]),
  );
  assert.equal(
    (await readAllocationEvidence(gh, { ...input, name: internationalName }))?.name,
    internationalName,
  );
  assert.deepEqual(calls, [jobArgs, annotationArgs]);
});

test('malformed job evidence and job transport failures stop before annotation reads', async () => {
  for (const response of [new Error('offline'), '{', 'null', JSON.stringify({ ...job, id: 0 }), JSON.stringify({ ...job, steps: undefined })]) {
    const { gh, calls } = github(response);
    assert.equal(await readAllocationEvidence(gh, input), undefined);
    assert.deepEqual(calls, [jobArgs]);
  }
});
