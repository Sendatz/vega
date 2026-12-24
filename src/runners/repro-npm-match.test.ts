import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type { ReproProof } from '../types.js';
import { matchRecordedFailure, npmStdoutReport } from './repro-node-match.js';
import { npmReproTargets } from './repro-npm-match.js';
import { banner, bug, jest, posttest, stable, suite, treeSpec, treeTap, type Entry } from './repro-npm.test.fixture.js';
import { classifyTestExecution } from './test-evidence.js';
import { writeReproArtifacts, type ReproCommandOutput } from './work.js';

type Points = Readonly<Record<string, 'pass' | 'fail' | 'skip'>>;
interface Streams { readonly stdout: string | Buffer; readonly stderr?: string }

const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'svega-npm-match-')));
test.after(() => rmSync(cwd, { recursive: true, force: true }));

const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function counts(points: Points, mark: string): string {
  const statuses = Object.values(points);
  const count = (status: string) => statuses.filter((entry) => entry === status).length;
  return [`tests ${statuses.length}`, 'suites 0', `pass ${count('pass')}`, `fail ${count('fail')}`, 'cancelled 0',
    `skipped ${count('skip')}`, 'todo 0', 'duration_ms 1.5'].map((line) => `${mark} ${line}\n`).join('');
}

function tap(points: Points): string {
  const body = Object.entries(points).map(([name, status], index) => `# Subtest: ${name}\n${status === 'fail' ? 'not ' : ''}ok ${index + 1} - ${name}${status === 'skip' ? ' # SKIP' : ''}\n  ---\n  duration_ms: 0.5\n  type: 'test'\n${status === 'fail' ? "  failureType: 'testCodeFailure'\n  code: 'ERR_ASSERTION'\n  name: 'AssertionError'\n" : ''}  ...\n`);
  return `TAP version 13\n${body.join('')}1..${body.length}\n${counts(points, '#')}`;
}

function spec(points: Points): string {
  const row = (name: string) => `${points[name] === 'fail' ? '✖' : '✔'} ${name} (0.5ms)\n`;
  const failing = Object.keys(points).filter((name) => points[name] === 'fail');
  const blocks = failing.map((name) => `test at bug.test.mjs:3:1\n${row(name)}  AssertionError [ERR_ASSERTION]: unequal\n      at TestContext.<anonymous> (${pathToFileURL(join(cwd, 'bug.test.mjs')).href}:3:9)\n      at Test.runInAsyncScope (node:async_hooks:214:14) {\n    code: 'ERR_ASSERTION',\n  }\n`);
  return Object.keys(points).map(row).join('') + counts(points, 'ℹ') + (failing.length === 0 ? '' : `\n✖ failing tests:\n\n${blocks.join('\n')}`);
}

const upToDate = '\nup to date in 130ms\n';
let attempt = 0;

async function match(
  before: Streams,
  after: Streams,
  change: { readonly command?: readonly string[]; readonly recorded?: Partial<ReproProof>; readonly rerun?: Partial<ReproCommandOutput>; readonly run?: Partial<ReproCommandOutput['run']>; readonly readAttempt?: number } = {},
) {
  attempt += 1;
  const command = change.command ?? ['npm', 'test'];
  const shared = { command, baseSha: 'a'.repeat(40), isolated: false, durationMs: 1, workspaceDigest: digest(cwd) };
  const red = { stdout: Buffer.from(before.stdout), stderr: Buffer.from(before.stderr ?? '') };
  const green = { stdout: Buffer.from(after.stdout), stderr: Buffer.from(after.stderr ?? '') };
  const artifactsDir = join(cwd, 'artifacts');
  await writeReproArtifacts(artifactsDir, attempt, red);
  return matchRecordedFailure({
    recorded: {
      ...shared, exitCode: 1, expectation: 'fail', ranAt: '2026-01-01T00:00:00.000Z',
      stdoutDigest: digest(red.stdout), stderrDigest: digest(red.stderr), ...change.recorded,
    },
    artifactsDir,
    attempt: change.readAttempt ?? attempt,
    cwd,
    rerun: {
      ...green, stdoutTruncated: false, stderrTruncated: false, missingDependencyWarning: false, execution: { status: 'success' },
      run: { ...shared, exitCode: 0, timedOut: false, stdoutDigest: digest(green.stdout), stderrDigest: digest(green.stderr), ...change.run },
      ...change.rerun,
    },
  });
}

const red: Points = { 'bug is fixed': 'fail', 'second bug': 'fail', stable: 'pass' };
const green: Points = { 'bug is fixed': 'pass', 'second bug': 'pass', stable: 'pass', extra: 'pass' };

test('npm repros pass only when every recorded Node failure passes', async () => {
  const crlf = (text: string) => text.replaceAll('\n', '\r\n');
  const runs: readonly (readonly [readonly string[], (text: string) => string])[] = [
    [['npm', 'test'], (text) => banner + text], [['npm', 'start'], (text) => text],
    [['npm', 'runScript', 'repro'], (text) => crlf(banner + text)], [['npm', 'install-test'], (text) => crlf(upToDate + banner) + text],
  ];
  for (const report of [tap, spec]) {
    for (const [command, wrap] of runs) {
      assert.equal(await match({ stdout: wrap(report(red)) }, { stdout: wrap(report(green)) }, { command }), true);
      assert.equal(await match({ stdout: wrap(report(red)) }, { stdout: wrap(report({ unrelated: 'pass' })) }, { command }), false);
    }
    assert.equal(await match({ stdout: banner, stderr: report(red) }, { stdout: banner, stderr: report(green) }), true);
    assert.equal(await match({ stdout: report(red) }, { stdout: report({ 'bug is fixed': 'pass' }) }), false);
  }
  assert.equal(await match({ stdout: tap(red) }, { stdout: tap({ ...green, 'second bug': 'skip' }) }), false);
});

test('a Node baseline stays checked when the candidate report is absent, altered, or ambiguous', async () => {
  const before = { stdout: banner + tap(red) };
  for (const stdout of ['', banner, jest(0), banner + spec(green), banner + banner + tap(green), banner + tap(green) + tap(green),
    `${banner}extra\n${tap(green)}`, banner + tap(green).slice(0, -20), Buffer.concat([Buffer.from(banner + tap(green)), Buffer.from([0xff])])]) {
    assert.equal(await match(before, { stdout }), false);
  }
  const after = { stdout: banner + tap(green) };
  assert.equal(await match(before, { ...after, stderr: tap(green) }), false);
  for (const change of [
    { rerun: { stdoutTruncated: true } }, { rerun: { stderrTruncated: true } }, { run: { exitCode: 1 } }, { run: { timedOut: true } },
    { run: { isolated: true } }, { run: { command: ['npm', 'run', 'other'] } }, { run: { stdoutDigest: '0'.repeat(64) } }, { run: { signal: 'SIGTERM' as const } },
  ]) assert.equal(await match(before, after, change), false);
});

function targets(stdout: string, exitCode: number, command: readonly string[] = ['npm', 'test']): readonly string[] {
  const text = npmStdoutReport(command, stdout);
  return npmReproTargets(text, classifyTestExecution({ exitCode, stdout: text, stderr: '' }), () => false) ?? [];
}

function fixes(before: string, after: string): boolean {
  const failed = targets(before, 1);
  const passed = targets(after, 0);
  return failed.length > 0 && failed.every((name) => passed.includes(name));
}

test('npm repros accept suites, thrown errors, debug output, and a posttest banner', async () => {
  const pairs: readonly (readonly [readonly Entry[], readonly Entry[]])[] = [
    [[bug('fail')], [bug('pass')]],
    [[suite('unit', bug('fail'), stable)], [suite('unit', bug('pass'), stable)]],
    [[suite('outer', suite('inner', bug('fail')), bug('pass')), suite('other', bug('skip'), stable)], [suite('outer', suite('inner', bug('pass')), bug('pass')), suite('other', bug('todo'), stable)]],
    [[{ name: 'parent', status: 'fail', children: [bug('fail'), stable] }], [{ name: 'parent', children: [bug('pass'), stable] }]],
    [[{ ...suite('unit', bug('cancel')), own: true }, stable], [suite('unit', bug('pass')), stable]],
  ];
  for (const report of [treeTap, treeSpec]) {
    for (const [before, after] of pairs) {
      for (const log of ['', 'debug 1']) {
        for (const tail of ['', posttest, `${posttest}done\n`]) {
          assert.equal(fixes(banner + report(before, log), banner + report(after, log) + tail), true);
        }
      }
      const crlf = (text: string) => text.replaceAll('\n', '\r\n');
      assert.equal(fixes(crlf(banner + report(before)), crlf(banner + report(after) + posttest)), true);
    }
    const before = [suite('unit', bug('fail'), stable)];
    const after = [suite('unit', bug('pass'), stable)];
    assert.equal(await match({ stdout: banner + report(before, 'debug 1') }, { stdout: banner + report(after, 'debug 2') + posttest }), true);
    assert.equal(await match({ stdout: banner + report(before) }, { stdout: banner + report([suite('other', bug('pass'), stable)]) }), false);
    assert.equal(await match({ stdout: report(before) }, { stdout: report(after) }, { command: ['node', '--test', 'bug.test.mjs'] }), false);
  }
});

test('unreadable or malformed Node baselines never pass', async () => {
  const after = { stdout: banner + tap(green) };
  const cutTap = tap(red).split('  ---')[0] ?? '';
  for (const stdout of [banner, banner + cutTap, cutTap, `${banner}TAP version 13\n`, banner + tap(red).slice(0, -20), banner + tap(green),
    banner + tap(red) + jest(1), spec(red).split('ℹ')[0] ?? '', `\x1b[31m${spec(red)}`]) {
    assert.equal(await match({ stdout }, after), false);
  }
  for (const stdout of [banner + tap(red), jest(1)]) {
    assert.equal(await match({ stdout }, after, { readAttempt: 10_000 }), false);
    assert.equal(await match({ stdout }, after, { recorded: { stdoutDigest: '0'.repeat(64) } }), false);
  }
});

test('non-Node npm scripts are reported as not Node and other commands keep their matcher', async () => {
  const plain = '\n> fixture@1.0.0 repro\n> node repro.js --test\n\n';
  const tape = 'TAP version 13\n# bug\nnot ok 1 should be equal\n  ---\n    operator: equal\n  ...\n\n1..1\n# tests 1\n# pass  0\n# fail  1\n';
  const nodeTap = 'TAP version 13\n# Subtest: bug.js\n    not ok 1 - bug\nnot ok 1 - bug.js # time=5.1ms\n1..1\n# failed 1 test\n# time=9ms\n';
  for (const stdout of ['', plain, `${plain}broken\n`, `\n> fixture@1.0.0 test\n> jest\n\n${jest(1)}`, ' Tests  1 failed (1)\n', tape, nodeTap, '  ✔ mocha row (45ms)\n  1) bug\n']) {
    assert.equal(await match({ stdout }, { stdout: '' }, { rerun: { stdoutTruncated: true } }), 'not-node');
  }
  const install = { command: ['npm', 'install'] };
  assert.equal(await match({ stdout: '' }, { stdout: '' }, install), 'not-node');
  assert.equal(await match({ stdout: '' }, { stdout: '' }, { ...install, readAttempt: 10_000 }), false);
  assert.equal(await match({ stdout: '' }, { stdout: '' }, { ...install, recorded: { stdoutDigest: '0'.repeat(64) } }), false);
  const direct = { command: ['node', '--test', 'bug.test.mjs'] };
  assert.equal(await match({ stdout: tap(red) }, { stdout: tap(green) }, direct), true);
  assert.equal(await match({ stdout: banner + tap(red) }, { stdout: banner + tap(green) }, direct), false);
  assert.equal(await match({ stdout: tap(red) }, { stdout: '' }, { command: ['pnpm', 'test'] }), undefined);
});

test('only npm install-test repros may print one install summary before the script banner', () => {
  const crlf = (text: string) => text.replaceAll('\n', '\r\n');
  const listed = (stdout: string, command: readonly string[]) => targets(stdout, 1, command).length;
  const report = tap(red);
  for (const verb of ['it', 'install-test', 'installTest', 'install-t']) {
    for (const stdout of [upToDate + banner + report, crlf(upToDate + banner + report), upToDate.replace('130ms', '2s') + banner + report, banner + report]) {
      assert.equal(listed(stdout, ['npm', verb]), 2);
    }
  }
  for (const stdout of [upToDate + report, upToDate + upToDate + banner + report, upToDate + banner + banner + report, banner + upToDate + report,
    `noise${upToDate}${banner}${report}`, `${upToDate}noise\n${banner}${report}`, upToDate + banner + upToDate + report, crlf(upToDate) + banner + report,
    ...['130', '1.5s', '130ms ok', '130ms\nok 1 - bug'].map((time) => upToDate.replace('130ms', time) + banner + report),
    '\nadded 1 package in 130ms\n' + banner + report]) {
    assert.equal(listed(stdout, ['npm', 'it']), 0);
  }
  for (const command of [['npm', 'test'], ['npm', 'run', 'it'], ['npm', 'install'], ['npm', 'cit']]) {
    assert.equal(listed(upToDate + banner + report, command), 0);
  }
});
