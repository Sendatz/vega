import assert from 'node:assert/strict';

import { existsSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { job, outside, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

test('job-run orders dependencies without --parallel', posixOnly, async (t) => {
  const { jobRun, events, reviews } = await setup(t);
  const report = await jobRun([
    { ...job('child', 'write=child.txt'), dependsOn: ['parent'] },
    job('parent', 'write=parent.txt'),
  ]);

  assert.deepEqual(report, { code: 0, jobs: [['child', 'approve', []], ['parent', 'approve', []]] });
  assert.deepEqual(events(), ['start parent', 'end parent', 'start child', 'end child']);
  assert.deepEqual(reviews(), ['parent', 'child']);
});

test('plan-waves and job-run dispatch the same ordered dependency waves', posixOnly, async (t) => {
  const { assertParity } = await setup(t);
  await assertParity([
    { ...job('child', 'inspect'), dependsOn: ['parent'], ownedPaths: ['child.txt'] },
    job('parent', 'inspect', ['parent.txt']),
  ], [['parent'], ['child']]);
});

test('plan-waves and job-run dispatch the same path, feature, and resource waves', posixOnly, async (t) => {
  const paths = await setup(t);
  await paths.assertParity([
    job('directory', 'inspect', ['dir/']),
    job('descendant', 'inspect', ['dir/file.txt']),
  ], [['directory'], ['descendant']]);

  const folded = await setup(t);
  await folded.assertParity([
    job('upper', 'inspect', ['Café/']),
    job('lower', 'inspect', ['café/file.txt']),
  ], [['upper'], ['lower']]);

  const disjoint = await setup(t);
  await disjoint.assertParity([
    job('dir', 'inspect PAIR', ['dir/']),
    job('dir2', 'inspect PAIR', ['dir2/file.txt']),
  ], [['dir', 'dir2']]);

  const feature = await setup(t);
  await feature.assertParity([
    { ...job('feature-a', 'inspect', ['a.txt']), features: ['login'] },
    { ...job('feature-b', 'inspect', ['b.txt']), features: ['login'] },
  ], [['feature-a'], ['feature-b']]);

  const resource = await setup(t);
  await resource.assertParity([
    { ...job('resource-a', 'inspect', ['a.txt']), resources: ['db'] },
    { ...job('resource-b', 'inspect', ['b.txt']), resources: ['db'] },
  ], [['resource-a'], ['resource-b']]);
});

test('plan-waves and job-run account for both paths of a rename declaration', posixOnly, async (t) => {
  const { assertParity } = await setup(t);
  await assertParity([
    job('rename', 'inspect', ['old.txt', 'new.txt']),
    job('old-side', 'inspect PAIR', ['old.txt']),
    job('new-side', 'inspect PAIR', ['new.txt']),
  ], [['rename'], ['old-side', 'new-side']]);
});

test('job-run missing scope matches plan-waves with an explicit empty scope', posixOnly, async (t) => {
  const { assertParity } = await setup(t);
  await assertParity([job('unknown-scope', 'inspect'), job('other', 'inspect', ['other.txt'])], [['unknown-scope'], ['other']]);
});

test('job-run skips descendants of a failed dependency without --parallel', posixOnly, async (t) => {
  const { runJobs, events, reviews } = await setup(t);
  const report = await runJobs([
    { ...job('grandchild', 'write=grandchild.txt'), dependsOn: ['child'] },
    { ...job('child', 'write=child.txt'), dependsOn: ['parent'] },
    job('parent', 'write=parent.txt REJECT'),
    job('solo', 'write=solo.txt'),
  ]);

  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs.map(({ jobId, verdict, attempts }) => [jobId, verdict, attempts.length]), [
    ['grandchild', 'escalate', 0], ['child', 'escalate', 0], ['parent', 'escalate', 1], ['solo', 'approve', 1],
  ]);
  assert.deepEqual(report.jobs.slice(0, 2).map(({ summary }) => summary),
    ['Skipped: dependency child did not pass', 'Skipped: dependency parent did not pass']);
  assert.deepEqual(events(), ['start parent', 'end parent', 'start solo', 'end solo']);
  assert.deepEqual(reviews(), ['parent', 'solo']);
});

test('job-run runs independent jobs together and never dispatches descendants of a failed job', posixOnly, async (t) => {
  const { runJobs, events, reviews } = await setup(t);
  const report = await runJobs([
    { ...job('grandchild', 'write=grandchild.txt', ['grandchild.txt']), dependsOn: ['child'] },
    { ...job('child', 'write=child.txt', ['child.txt']), dependsOn: ['parent'] },
    job('parent', 'write=parent.txt PAIR REJECT', ['parent.txt']),
    job('solo', 'write=solo.txt PAIR', ['solo.txt']),
  ], '--parallel', '2');

  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs.map(({ jobId, verdict, attempts }) => [jobId, verdict, attempts.length]), [
    ['grandchild', 'escalate', 0], ['child', 'escalate', 0], ['parent', 'escalate', 1], ['solo', 'approve', 1],
  ]);
  assert.deepEqual(report.jobs.slice(0, 2).map(({ summary }) => summary),
    ['Skipped: dependency child did not pass', 'Skipped: dependency parent did not pass']);
  assert.deepEqual(events().slice(0, 2).sort(), ['start parent', 'start solo']);
  assert.deepEqual(events().slice(2).sort(), ['end parent', 'end solo']);
  assert.deepEqual(reviews().sort(), ['parent', 'solo']);
});

test('job-run serializes missing, empty or overlapping scopes and shared features or resources', posixOnly, async (t) => {
  const { jobRun, events } = await setup(t);
  const a = job('a', 'write=a.txt WAIT', ['a.txt']);
  const b = job('b', 'write=b.txt WAIT', ['b.txt']);
  const cases = [
    [job('a', 'write=a.txt WAIT'), job('b', 'write=b.txt WAIT')],
    [job('a', 'inspect WAIT', []), b],
    [job('a', 'write=dir/a.txt WAIT', ['dir/']), job('b', 'write=dir/b.txt WAIT', ['dir/b.txt'])],
    [{ ...a, features: ['login'] }, { ...b, features: ['login'] }],
    [{ ...a, resources: ['db'] }, { ...b, resources: ['db'] }],
  ];
  for (const jobs of cases) {
    const before = events().length;
    const report = await jobRun(jobs, '--parallel', '2');
    assert.equal(report.code, 0, JSON.stringify(report.jobs));
    assert.deepEqual(events().slice(before), ['start a', 'end a', 'start b', 'end b'], JSON.stringify(jobs));
  }
});

test('job-run enforces --max-diff-lines on the actual diff and preserves ownership checks', posixOnly, async (t) => {
  const { jobRun, reviews } = await setup(t);
  const report = await jobRun([
    job('over', 'write=over.txt:4'),
    job('deletion', 'write=new.txt:3 remove=keep.txt'),
    job('within', 'write=within.txt:3 binary=data.bin'),
    job('outside', 'write=stray.txt', ['owned.txt']),
  ], '--max-diff-lines', '3');

  const over = ['escalate', ['Mission scope budget exceeded', 'changed lines 4 exceed budget 3']];
  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs, [
    ['over', ...over], ['deletion', ...over], ['within', 'approve', []], ['outside', ...outside('stray.txt')],
  ]);
  assert.deepEqual(reviews(), ['within']);
});

test('mission accepts both run options when the action is implicit', posixOnly, async (t) => {
  const { run, manifest, events, proof } = await setup(t);
  writeFileSync(manifest, JSON.stringify([job('a', 'write=a.txt:5')]));
  const result = await run('mission', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong',
    '--parallel', '2', '--max-diff-lines=5', '--test-mode', 'unit', '--svega-bin', proof);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(events(), ['start a', 'end a']);
});

test('job-run stops changes outside ownedPaths before review, including either side of a rename', posixOnly, async (t) => {
  const { jobRun, reviews } = await setup(t);
  const report = await jobRun([
    job('untracked', 'write=owned.txt write=stray.txt', ['owned.txt']),
    job('source', 'move=keep.txt:moved.txt', ['moved.txt']),
    job('destination', 'move=keep.txt:moved.txt', ['keep.txt']),
    job('deleted', 'remove=keep.txt', ['owned.txt']),
    job('sibling', 'write=owned-not.txt', ['owned']),
    job('backslash', 'write=owned\\x.txt', ['owned']),
    job('file-as-directory', 'write=owned.txt', ['owned.txt/']),
    job('constructor', 'write=owned.txt', []),
    job('inside', 'write=owned/a.txt write=deep/b.txt move=keep.txt:owned/kept.txt', ['keep.txt', 'owned', 'deep/']),
    job('unspecified', 'write=other.txt'),
  ]);

  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs, [
    ['untracked', ...outside('stray.txt')],
    ['source', ...outside('keep.txt')],
    ['destination', ...outside('moved.txt')],
    ['deleted', ...outside('keep.txt')],
    ['sibling', ...outside('owned-not.txt')],
    ['backslash', ...outside('owned\\x.txt')],
    ['file-as-directory', ...outside('owned.txt')],
    ['constructor', ...outside('owned.txt')],
    ['inside', 'approve', []],
    ['unspecified', 'approve', []],
  ]);
  assert.deepEqual(reviews().sort(), ['inside', 'unspecified']);
});

test('job-run allows an unchanged empty scope and leaves undeclared paths unrestricted', posixOnly, async (t) => {
  const { jobRun } = await setup(t);
  const report = await jobRun([job('unchanged', 'inspect', []), job('constructor', 'write=other.txt')]);
  assert.deepEqual(report, { code: 0, jobs: [['unchanged', 'approve', []], ['constructor', 'approve', []]] });
});

test('job-run accepts another Unicode spelling reported by Git only for the same file', posixOnly, async (t) => {
  const { root, jobRun } = await setup(t);
  const nfc = 'café';
  const nfd = nfc.normalize('NFD');
  writeFileSync(join(root, nfd), '');
  const aliases = existsSync(join(root, nfc));
  const report = await jobRun([
    job('file', `write=${nfd}.txt`, [`${nfd}.txt`]),
    job('directory', `write=${nfd}/a.txt`, [`${nfd}/`]),
    job('case', `write=${nfd}.txt`, [`${nfd.toUpperCase()}.txt`]),
    job('sibling', `write=${nfd}.txt write=${nfd}-not.txt`, [`${nfd}.txt`]),
    job('file-as-directory', `write=${nfd}.txt`, [`${nfd}.txt/`]),
  ]);

  const reported = process.platform === 'darwin' ? nfc : nfd;
  const same = (file: string) => file.startsWith(nfd) || aliases ? ['approve', []] : outside(file);
  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs, [
    ['file', ...same(`${reported}.txt`)],
    ['directory', ...same(`${reported}/a.txt`)],
    ['case', ...outside(`${reported}.txt`)],
    ['sibling', ...outside(`${reported}-not.txt`)],
    ['file-as-directory', ...outside(`${reported}.txt`)],
  ]);
});

test('job-run keeps distinct Unicode spellings apart when Git does', posixOnly, async (t) => {
  const nfc = 'café.txt';
  const nfd = nfc.normalize('NFD');
  const literal = await setup(t);
  literal.git('config', 'core.precomposeunicode', 'false');
  const distinct = await literal.jobRun([job('literal', `write=${nfd}`, [nfc])]);
  assert.deepEqual(distinct, { code: 1, jobs: [['literal', ...outside(nfd)]] });

  const tracked = await setup(t);
  const blob = tracked.git('hash-object', '-w', 'keep.txt');
  for (const name of [nfc, nfd]) {
    writeFileSync(join(tracked.repo, name), 'keep\n');
    tracked.git('-c', 'core.precomposeunicode=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},${name}`);
  }
  tracked.git('commit', '-qm', 'both spellings');
  const both = await tracked.jobRun([job('both', `write=${nfc}`, [nfd])]);
  assert.deepEqual(both, { code: 1, jobs: [['both', ...outside(nfc)]] });
});
