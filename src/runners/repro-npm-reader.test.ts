import assert from 'node:assert/strict';
import test from 'node:test';
import { hasNodeTestEvidence, isNpmRepro, isNpmScriptRepro, npmReportText, npmReproTargets, withoutNpmBanner } from './repro-npm-match.js';
import { banner, bug, jest, posttest, stable, suite, treeSpec, treeTap } from './repro-npm.test.fixture.js';
import { classifyTestExecution } from './test-evidence.js';

function targets(stdout: string, exitCode: number): readonly string[] {
  const text = npmReportText(stdout);
  return npmReproTargets(text, classifyTestExecution({ exitCode, stdout: text, stderr: '' }), () => false) ?? [];
}

function fixes(before: string, after: string): boolean {
  const failed = targets(before, 1);
  const passed = targets(after, 0);
  return failed.length > 0 && failed.every((name) => passed.includes(name));
}

test('npm repros compare the whole nested name and reject ambiguous suite reports', () => {
  const before = [suite('unit', bug('fail'), stable), suite('other', stable)];
  const fixed = [suite('unit', bug('pass'), stable), suite('other', stable)];
  for (const report of [treeTap, treeSpec]) {
    const stdout = banner + report(before);
    const rejects = (after: string) => assert.equal(fixes(stdout, after), false, after);
    assert.equal(fixes(stdout, banner + report(fixed)), true);
    for (const after of [
      [suite('unit', stable), suite('other', bug('pass'), stable)],
      [suite('unit', stable), bug('pass')],
      [suite('wrapper', ...fixed)],
      [suite('unit', bug('skip'), stable)], [suite('unit', bug('todo'), stable)],
      [suite('unit', bug('pass'), bug('pass'))], [suite('unit', bug('pass')), stable, stable],
      [suite('unit', bug('pass')), suite('unit', bug('pass'))],
      [suite('unit', suite('bug'), stable)],
      [suite('unit', stable)], [suite('unit')], [],
    ]) rejects(banner + report(after));
    const green = report(fixed);
    for (const after of [green.replace(/^.*bug.*$/m, ''), green.replace(/([#ℹ]) suites 2/, '$1 suites 1'), green.replace(/([#ℹ]) tests 3/, '$1 tests 4'),
      green.slice(0, green.indexOf('duration_ms 1.5')), green.slice(green.indexOf('stable')), `${green}noise\n`, green + green, green + posttest + green,
      green + posttest + report([bug('fail')]), `${green}${posttest}${jest(0)}`, `${green}\n> fixture@1.0.0 posttest\n> node --test\n\n`]) rejects(banner + after);
    assert.equal(fixes(banner + report([suite('unit', bug('fail'), bug('fail'))]), banner + green), false);
    assert.equal(fixes(banner + report([{ name: 'bug.test.mjs', status: 'fail' }]), banner + report([{ name: 'bug.test.mjs' }, stable])), false);
    assert.equal(fixes(stdout.slice(0, -10), banner + green), false);
  }
  for (const log of ['✔ bug (0.5ms)', '▶ unit', 'partial ✔ bug (0.5ms)']) {
    assert.equal(fixes(banner + treeSpec(before), banner + treeSpec([stable], log)), false);
    assert.equal(fixes(banner + treeSpec(before), banner + treeSpec(fixed, log)), false);
  }
});

test('recognizes npm script commands, one leading banner, and Node evidence', () => {
  for (const command of [['npm', 'test'], ['npm', 't'], ['npm', 'tst'], ['npm', 'run', 'repro'], ['npm', 'run-script', 'repro'], ['npm', 'rum', 'repro'],
    ['npm', 'urn', 'repro'], ['npm', '--prefix', 'app', 'test'], ['/usr/bin/npm', 'test'], ['C:\\nodejs\\npm.cmd', 'test'], ['NPM.CMD', 'run', 'repro'],
    ['npm', 'start'], ['npm', 'runScript', 'repro'], ['npm.cmd', 'start'], ['npm.cmd', 'runScript', 'repro']]) {
    assert.equal(isNpmScriptRepro(command), true, command.join(' '));
  }
  for (const line of ['-- test', '-- start', 'runS repro', 'runSc repro', 'run-sc repro', '--prefix app test', '--prefix=app run repro',
    '-w pkg test', '--workspace pkg test', '--loglevel error test', '--silent test', '--workspaces true test', 'test -- args',
    '--logl error test', '-gw pkg test', '--otp 1 test', '--silent true test', '--offline test', '--prefix=install test',
    '--otp install start', '--tag install test', '--user-agent view test']) {
    assert.equal(isNpmScriptRepro(['npm', ...line.split(' ')]), true, line);
  }
  for (const command of [[], ['npm'], ['npm', 'install'], ['npm', 'exec', '--', 'test'], ['pnpm', 'test'], ['npx', 'test'], ['node', 'npm', 'test']]) {
    assert.equal(isNpmScriptRepro(command), false, command.join(' '));
  }
  for (const line of ['install start', 'i start', 'install runScript', 'exec start', 'i test', 'run-x', '--prefix test install', 'view pkg test',
    'install -- test', '-- install test', '--prefix app',
    '--silent install start', '--loglevel error exec start', '--offline i test', '--silent true view test']) {
    assert.equal(isNpmScriptRepro(['npm', ...line.split(' ')]), false, line);
  }
  assert.equal(isNpmRepro(['npm', 'install']), true);
  assert.equal(isNpmRepro(['pnpm', 'test']), false);
  assert.equal(withoutNpmBanner('\n> test\n> one\n> two\n\nbody\n'), 'body\n');
  assert.equal(withoutNpmBanner(banner + banner), banner);
  for (const text of ['> quoted\n> text\n\nbody\n', '\n> only one line\n\nbody\n', `log\n${banner}`]) assert.equal(withoutNpmBanner(text), text);
  assert.equal(hasNodeTestEvidence('\n> test\n> tsc && NODE_ENV=x node --import tsx --test a.ts\n\n'), true);
});
