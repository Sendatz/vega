import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AgentJobSpec } from './core/agent-router.js';
import { ensureDir, resolveCacheRoot } from './core/cache.js';
import type { MissionReport } from './runners/mission.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const posixOnly = { skip: process.platform === 'win32', timeout: 120_000 };

const builder = String.raw`#!/usr/bin/env node
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { dirname } = require('node:path');
const { execFileSync } = require('node:child_process');
const prompt = readFileSync(0, 'utf8');
const task = /^Task: (.*)$/m.exec(prompt)[1];
const id = /^Implement job (\S+) in /m.exec(prompt)[1];
const log = process.env.FIXTURE_EVENTS;
appendFileSync(log, 'start ' + id + '\n');
for (const step of task.split(' ')) {
  const [action, value] = step.split('=');
  if (action === 'write') {
    mkdirSync(dirname(value), { recursive: true });
    writeFileSync(value, 'changed\n');
  }
  if (action === 'move') execFileSync('git', ['mv', ...value.split(':')]);
  if (action === 'remove') execFileSync('git', ['rm', '-q', value]);
}
appendFileSync(log, 'end ' + id + '\n');
`;

const verifier = String.raw`#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs');
const prompt = readFileSync(0, 'utf8');
const id = /^Independently review job (\S+) in /m.exec(prompt)[1];
appendFileSync(process.env.FIXTURE_LOG, id + '\n');
process.stdout.write(JSON.stringify(/^Task: .*REJECT/m.test(prompt)
  ? { verdict: 'reject', summary: 'Rejected', blockingReasons: ['fixture rejection'] }
  : { verdict: 'approve', summary: 'Approved' }));
`;

async function setup(t: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'mission-schedule-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const configDir = join(home, '.config', 'svega');
  const log = join(root, 'reviews.log');
  const builds = join(root, 'events.log');
  for (const dir of [repo, bin, configDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(configDir, 'agents.json'), JSON.stringify({
    version: 1,
    targets: [{ id: 'cheap', harness: 'claude' }, { id: 'strong', harness: 'codex' }],
    strategy: { kind: 'fixed', target: 'cheap' },
  }));
  writeFileSync(join(bin, 'claude'), builder, { mode: 0o755 });
  writeFileSync(join(bin, 'codex'), verifier, { mode: 0o755 });
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = {
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    HOME: home, XDG_CONFIG_HOME: dirname(configDir), XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'), TMPDIR: root, FIXTURE_LOG: log, FIXTURE_EVENTS: builds,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '--template=', '-qb', 'main');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repo, 'keep.txt'), 'keep\n');
  git('add', '.');
  git('commit', '-qm', 'init');

  const runJobs = (jobs: readonly AgentJobSpec[]) => {
    const manifest = join(root, 'jobs.json');
    writeFileSync(manifest, JSON.stringify(jobs));
    const result = spawnSync(process.execPath, [
      cli, 'job-run', 'run', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong',
      '--max-fix-rounds', '0', '--json', '--cwd', repo, '--home', home,
    ], { env, encoding: 'utf8', timeout: 110_000 });
    assert.ifError(result.error);
    assert.ok(result.stdout, result.stderr);
    const report: MissionReport = JSON.parse(result.stdout);
    return { code: result.status, jobs: report.jobs };
  };
  const jobRun = (jobs: readonly AgentJobSpec[]) => {
    const { code, jobs: outcomes } = runJobs(jobs);
    return { code, jobs: outcomes.map(({ jobId, verdict, blockingReasons }) => [jobId, verdict, blockingReasons]) };
  };
  const reviews = () => readFileSync(log, 'utf8').trim().split('\n');
  const events = () => existsSync(builds) ? readFileSync(builds, 'utf8').trim().split('\n') : [];
  return { root, repo, git, jobRun, runJobs, reviews, events };
}

function job(id: string, prompt: string, ownedPaths?: readonly string[]): AgentJobSpec {
  return { id, role: 'implement', prompt, ...(ownedPaths === undefined ? {} : { ownedPaths }) };
}

const outside = (file: string) => ['escalate', ['Mission scope budget exceeded', `${file}: not-allowed`]];

test('job-run orders dependencies without --parallel', posixOnly, async (t) => {
  const { jobRun, events, reviews } = await setup(t);
  const report = jobRun([
    { ...job('child', 'write=child.txt'), dependsOn: ['parent'] },
    job('parent', 'write=parent.txt'),
  ]);

  assert.deepEqual(report, { code: 0, jobs: [['child', 'approve', []], ['parent', 'approve', []]] });
  assert.deepEqual(events(), ['start parent', 'end parent', 'start child', 'end child']);
  assert.deepEqual(reviews(), ['parent', 'child']);
});

test('job-run skips descendants of a failed dependency without --parallel', posixOnly, async (t) => {
  const { runJobs, events, reviews } = await setup(t);
  const report = runJobs([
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

test('job-run stops changes outside ownedPaths before review, including either side of a rename', posixOnly, async (t) => {
  const { jobRun, reviews } = await setup(t);
  const report = jobRun([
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
  const report = jobRun([job('unchanged', 'inspect', []), job('constructor', 'write=other.txt')]);
  assert.deepEqual(report, { code: 0, jobs: [['unchanged', 'approve', []], ['constructor', 'approve', []]] });
});

test('job-run accepts another Unicode spelling reported by Git only for the same file', posixOnly, async (t) => {
  const { root, jobRun } = await setup(t);
  const nfc = 'café';
  const nfd = nfc.normalize('NFD');
  writeFileSync(join(root, nfd), '');
  const aliases = existsSync(join(root, nfc));
  const report = jobRun([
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
  const distinct = literal.jobRun([job('literal', `write=${nfd}`, [nfc])]);
  assert.deepEqual(distinct, { code: 1, jobs: [['literal', ...outside(nfd)]] });

  const tracked = await setup(t);
  const blob = tracked.git('hash-object', '-w', 'keep.txt');
  for (const name of [nfc, nfd]) {
    writeFileSync(join(tracked.repo, name), 'keep\n');
    tracked.git('-c', 'core.precomposeunicode=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},${name}`);
  }
  tracked.git('commit', '-qm', 'both spellings');
  const both = tracked.jobRun([job('both', `write=${nfc}`, [nfd])]);
  assert.deepEqual(both, { code: 1, jobs: [['both', ...outside(nfc)]] });
});
