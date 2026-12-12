import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const posixOnly = { skip: process.platform === 'win32', timeout: 120_000 };

const builder = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { dirname } = require('node:path');
const { execFileSync } = require('node:child_process');
const prompt = readFileSync(0, 'utf8');
const task = /^Task: (.*)$/m.exec(prompt)[1];
const id = /^Implement job (\\S+) in /m.exec(prompt)[1];
const log = process.env.FIXTURE_LOG;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
appendFileSync(log, 'start ' + id + '\\n');
if (task.includes('PAIR')) {
  const deadline = Date.now() + 30000;
  while (readFileSync(log, 'utf8').split('\\n').filter((line) => line.startsWith('start ')).length < 2) {
    if (Date.now() > deadline) process.exit(3);
    sleep(20);
  }
} else {
  sleep(400);
}
for (const step of task.match(/(write|move|remove)=\\S+/g) ?? []) {
  const [action, value] = step.split('=');
  if (action === 'write') {
    const [file, lines = '1'] = value.split(':');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, id + '\\n'.repeat(Number(lines)));
  }
  if (action === 'move') execFileSync('git', ['mv', ...value.split(':')]);
  if (action === 'remove') execFileSync('git', ['rm', '-q', value]);
}
appendFileSync(log, 'end ' + id + '\\n');
`;

const verifier = `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
const reject = /^Task: .*REJECT/m.test(readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(reject
  ? { verdict: 'reject', summary: 'Rejected', blockingReasons: ['fixture rejection'] }
  : { verdict: 'approve', summary: 'Approved' }));
`;

interface JobReport {
  readonly jobId: string;
  readonly verdict: string;
  readonly summary: string;
  readonly blockingReasons: readonly string[];
  readonly attempts: readonly unknown[];
}

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-schedule-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const cache = join(root, 'cache');
  const configDir = join(home, '.config', 'svega');
  const log = join(root, 'events.log');
  for (const dir of [repo, bin, configDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(configDir, 'agents.json'), JSON.stringify({
    version: 1,
    targets: [{ id: 'cheap', harness: 'claude' }, { id: 'strong', harness: 'codex' }],
    strategy: { kind: 'fixed', target: 'cheap' },
  }));
  writeFileSync(join(bin, 'claude'), builder, { mode: 0o755 });
  writeFileSync(join(bin, 'codex'), verifier, { mode: 0o755 });
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'seed.txt'), 'seed\n');
  writeFileSync(join(repo, 'keep.txt'), 'keep\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: cache, FIXTURE_LOG: log, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
  };
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args, '--cwd', repo, '--home', home],
    { env, encoding: 'utf8', timeout: 110_000 });
  const jobRun = (jobs: readonly object[], ...args: string[]) => {
    const manifest = join(root, 'jobs.json');
    writeFileSync(manifest, JSON.stringify(jobs));
    const result = run('job-run', 'run', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong',
      '--max-fix-rounds', '0', '--json', ...args);
    assert.ok(result.stdout, result.stderr);
    const report: { readonly status: string; readonly jobs: readonly JobReport[] } = JSON.parse(result.stdout);
    return { code: result.status, ...report };
  };
  const events = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  return { root, cache, git, run, jobRun, events };
}

function job(id: string, task: string, fields: object = {}) {
  return { id, role: 'implement', prompt: `write=${id}.txt ${task}`, ...fields };
}

function verdicts(jobs: readonly JobReport[]) {
  return Object.fromEntries(jobs.map(({ jobId, verdict }) => [jobId, verdict]));
}

test('job-run runs independent jobs together and never dispatches descendants of a failed job', posixOnly, (t) => {
  const { jobRun, events } = setup(t);

  const report = jobRun([
    job('grandchild', '', { dependsOn: ['child'], ownedPaths: ['grandchild.txt'] }),
    job('child', '', { dependsOn: ['parent'], ownedPaths: ['child.txt'] }),
    job('parent', 'PAIR REJECT', { ownedPaths: ['parent.txt'] }),
    job('solo', 'PAIR', { ownedPaths: ['solo.txt'] }),
  ], '--parallel', '2');

  assert.equal(report.code, 1);
  assert.deepEqual(verdicts(report.jobs), { grandchild: 'escalate', child: 'escalate', parent: 'escalate', solo: 'approve' },
    JSON.stringify(report.jobs));
  assert.deepEqual(events().filter((line) => line.startsWith('start ')).sort(), ['start parent', 'start solo']);
  assert.deepEqual(report.jobs.slice(0, 2).map(({ summary, attempts }) => [summary, attempts.length]),
    [['Skipped: dependency child did not pass', 0], ['Skipped: dependency parent did not pass', 0]]);
});

test('job-run orders dependencies without --parallel', posixOnly, (t) => {
  const { jobRun, events } = setup(t);

  const report = jobRun([job('child', '', { dependsOn: ['parent'] }), job('parent', '')]);

  assert.equal(report.code, 0, JSON.stringify(report.jobs));
  assert.deepEqual(events(), ['start parent', 'end parent', 'start child', 'end child']);
});

test('job-run serializes undeclared scopes and shared features or resources under --parallel', posixOnly, (t) => {
  const { jobRun, events } = setup(t);
  const cases = [
    [job('a', ''), job('b', '')],
    [job('c', '', { ownedPaths: ['c.txt'], features: ['login'] }), job('d', '', { ownedPaths: ['d.txt'], features: ['login'] })],
    [job('e', '', { ownedPaths: ['e.txt'], resources: ['db'] }), job('f', '', { ownedPaths: ['f.txt'], resources: ['db'] })],
  ];

  for (const jobs of cases) {
    const before = events().length;
    const report = jobRun(jobs, '--parallel', '2');
    assert.equal(report.code, 0, JSON.stringify(report.jobs));
    const [first, second] = jobs.map(({ id }) => id);
    assert.deepEqual(events().slice(before), [`start ${first}`, `end ${first}`, `start ${second}`, `end ${second}`]);
  }
});

test('job-run rejects malformed --parallel before dispatch and keeps it off other actions', posixOnly, (t) => {
  const { root, cache, run, events } = setup(t);
  const manifest = join(root, 'jobs.json');
  writeFileSync(manifest, JSON.stringify([job('a', '')]));

  for (const value of ['0', '-1', '1.5', '2x', '1e1', ' 2', '']) {
    const result = run('job-run', 'run', '--jobs', manifest, `--parallel=${value}`);
    assert.equal(result.status, 1, value);
    assert.match(result.stderr, /--parallel must be an integer of at least 1/, value);
  }
  for (const args of [['job-run', 'prepare', '--jobs', manifest], ['job-run', 'finish', 'run', 'job'], ['mission', 'gate', 'run', 'job']]) {
    const result = run(...args, '--parallel', '2');
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /Unknown option '--parallel'/, args.join(' '));
  }
  assert.deepEqual(events(), []);
  assert.equal(existsSync(join(cache, 'runs')), false);
});

test('job-run blocks every changed path outside ownedPaths, including the old side of a rename', posixOnly, (t) => {
  const { jobRun } = setup(t);
  const scoped = (id: string, steps: string, ownedPaths: readonly string[]) =>
    ({ id, role: 'implement', prompt: steps, ownedPaths });

  const report = jobRun([
    scoped('untracked', 'write=owned.txt write=stray.txt', ['owned.txt']),
    scoped('renamed', 'move=keep.txt:moved.txt', ['moved.txt']),
    scoped('deleted', 'write=owned.txt remove=keep.txt', ['owned.txt']),
    scoped('sibling', 'write=owned-not.txt', ['owned']),
    scoped('backslash', 'write=owned\\x.txt', ['owned']),
    scoped('file-as-directory', 'write=owned.txt', ['owned.txt/']),
    scoped('nothing', 'write=owned.txt', []),
    scoped('inside', 'write=owned/a.txt write=deep/b.txt move=keep.txt:owned/kept.txt', ['keep.txt', 'owned', 'deep/']),
  ]);

  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs.map(({ jobId, verdict, blockingReasons }) => [jobId, verdict, blockingReasons]), [
    ['untracked', 'escalate', ['Mission scope budget exceeded', 'stray.txt: not-allowed']],
    ['renamed', 'escalate', ['Mission scope budget exceeded', 'keep.txt: not-allowed']],
    ['deleted', 'escalate', ['Mission scope budget exceeded', 'keep.txt: not-allowed']],
    ['sibling', 'escalate', ['Mission scope budget exceeded', 'owned-not.txt: not-allowed']],
    ['backslash', 'escalate', ['Mission scope budget exceeded', 'owned\\x.txt: not-allowed']],
    ['file-as-directory', 'escalate', ['Mission scope budget exceeded', 'owned.txt: not-allowed']],
    ['nothing', 'escalate', ['Mission scope budget exceeded', 'owned.txt: not-allowed']],
    ['inside', 'approve', []],
  ]);
});

test('job-run enforces --max-diff-lines on the actual diff', posixOnly, (t) => {
  const { jobRun } = setup(t);

  const report = jobRun([
    { id: 'over', role: 'implement', prompt: 'write=over.txt:4' },
    { id: 'deletion', role: 'implement', prompt: 'write=new.txt:3 remove=keep.txt' },
    { id: 'within', role: 'implement', prompt: 'write=within.txt:3' },
  ], '--max-diff-lines', '3');

  assert.deepEqual(report.jobs.map(({ jobId, verdict, blockingReasons }) => [jobId, verdict, blockingReasons]), [
    ['over', 'escalate', ['Mission scope budget exceeded', 'changed lines 4 exceed budget 3']],
    ['deletion', 'escalate', ['Mission scope budget exceeded', 'changed lines 4 exceed budget 3']],
    ['within', 'approve', []],
  ]);
});

test('job-run rejects malformed --max-diff-lines before dispatch and keeps it off other actions', posixOnly, (t) => {
  const { root, cache, run, events } = setup(t);
  const manifest = join(root, 'jobs.json');
  writeFileSync(manifest, JSON.stringify([job('a', '')]));

  for (const value of ['0', '-1', '1.5', '']) {
    const result = run('job-run', 'run', '--jobs', manifest, `--max-diff-lines=${value}`);
    assert.equal(result.status, 1, value);
    assert.match(result.stderr, /--max-diff-lines must be an integer of at least 1/, value);
  }
  const prepare = run('job-run', 'prepare', '--jobs', manifest, '--max-diff-lines', '5');
  assert.equal(prepare.status, 1);
  assert.match(prepare.stderr, /Unknown option '--max-diff-lines'/);
  assert.deepEqual(events(), []);
  assert.equal(existsSync(join(cache, 'runs')), false);
});

test('job-run run rejects repeated or unusable scheduling flags before dispatch', posixOnly, (t) => {
  const { root, cache, run, events } = setup(t);
  const manifest = join(root, 'jobs.json');
  writeFileSync(manifest, JSON.stringify([job('a', '')]));
  const rejects = (message: RegExp, ...args: string[]) => {
    const result = run('job-run', 'run', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong', ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
    assert.deepEqual(events(), [], args.join(' '));
  };

  for (const flag of ['--parallel', '--max-diff-lines']) {
    const once = new RegExp(`${flag} may be given only once`);
    for (const [first, second] of [['2x', '2'], ['2', '2x'], ['2', '2'], ['2x', '2x']]) {
      rejects(once, `${flag}=${first}`, `${flag}=${second}`);
    }
    rejects(once, flag, '2x', `${flag}=2`);
    rejects(once, `${flag}=2x`, flag, '2');
    for (const value of ['junk', '2.5', '9007199254740992', '0', '-2']) {
      rejects(new RegExp(`${flag} must be an integer of at least 1`), `${flag}=${value}`);
    }
    rejects(new RegExp(`Option '${flag}(?: <value>)?' argument`), flag);
  }
  assert.equal(existsSync(join(cache, 'runs')), false);

  const valid = run('job-run', 'run', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong',
    '--parallel', '2', '--max-diff-lines=5');
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(events(), ['start a', 'end a']);
});

test('job-run accepts an owned path that Git reports in another Unicode form only for the same file', posixOnly, (t) => {
  const { root, jobRun } = setup(t);
  const nfc = 'café';
  const nfd = 'café';
  writeFileSync(join(root, nfd), '');
  const aliases = existsSync(join(root, nfc));
  const scoped = (id: string, steps: string, ownedPaths: readonly string[]) =>
    ({ id, role: 'implement', prompt: steps, ownedPaths });

  const report = jobRun([
    scoped('file', `write=${nfd}.txt`, [`${nfd}.txt`]),
    scoped('directory', `write=${nfd}/a.txt`, [`${nfd}/`]),
    scoped('case', `write=${nfd}.txt`, [`Café.txt`]),
    scoped('sibling', `write=${nfd}.txt write=${nfd}-not.txt`, [`${nfd}.txt`]),
    scoped('file-as-directory', `write=${nfd}.txt`, [`${nfd}.txt/`]),
  ]);

  const outside = (file: string) => ['escalate', ['Mission scope budget exceeded', `${file}: not-allowed`]];
  const same = (file: string) => file.startsWith(nfd) || aliases ? ['approve', []] : outside(file);
  const reported = (text: string) => process.platform === 'darwin' ? text.normalize('NFC') : text;
  assert.deepEqual(report.jobs.map(({ jobId, verdict, blockingReasons }) => [jobId, verdict, blockingReasons]), [
    ['file', ...same(reported(`${nfd}.txt`))],
    ['directory', ...same(reported(`${nfd}/a.txt`))],
    ['case', ...outside(reported(`${nfd}.txt`))],
    ['sibling', ...outside(reported(`${nfd}-not.txt`))],
    ['file-as-directory', ...outside(reported(`${nfd}.txt`))],
  ]);
});

test('job-run keeps distinct Unicode spellings apart when Git does', posixOnly, (t) => {
  const nfc = 'café.txt';
  const nfd = 'café.txt';
  const literal = setup(t);
  literal.git('config', 'core.precomposeunicode', 'false');
  const distinct = literal.jobRun([{ id: 'literal', role: 'implement', prompt: `write=${nfd}`, ownedPaths: [nfc] }]);
  assert.deepEqual(distinct.jobs.map(({ verdict, blockingReasons }) => [verdict, blockingReasons]),
    [['escalate', ['Mission scope budget exceeded', `${nfd}: not-allowed`]]]);

  const tracked = setup(t);
  const blob = tracked.git('hash-object', '-w', 'seed.txt');
  for (const name of [nfc, nfd]) {
    writeFileSync(join(tracked.root, 'repo', name), 'seed\n');
    tracked.git('-c', 'core.precomposeunicode=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},${name}`);
  }
  tracked.git('commit', '-qm', 'both spellings');
  const both = tracked.jobRun([{ id: 'both', role: 'implement', prompt: `write=${nfd}`, ownedPaths: [nfd] }]);
  if (existsSync(join(tracked.root, 'repo', nfc)) && process.platform === 'darwin') {
    assert.deepEqual(both.jobs.map(({ verdict, blockingReasons }) => [verdict, blockingReasons]),
      [['escalate', ['Mission scope budget exceeded', `${nfc}: not-allowed`]]]);
  }
});
