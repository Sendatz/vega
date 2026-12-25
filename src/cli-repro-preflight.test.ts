import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath, loadWorkStore, workArtifactsDir } from './core/work.js';
import { matchRecordedFailure } from './runners/repro-node-match.js';
import type { ReproCommandOutput, WorkExecutor } from './runners/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

interface Reply {
  readonly error?: string;
  readonly next: string;
}

const note = '# checked both numbers\n';
const header = 'TAP version 13\n';
const nodeTest = ['node', '--test', '--test-reporter=tap', 'signed.test.mjs'];
const failureFields = [
  "  location: 'signed.test.mjs:4:1'",
  "  failureType: 'testCodeFailure'",
  '  error: |-',
  '    Expected values to be strictly equal:',
  '    ',
  '    3 !== -1',
  '    ',
  "  code: 'ERR_ASSERTION'",
  "  name: 'AssertionError'",
  '  expected: -1',
  '  actual: 3',
  "  operator: 'strictEqual'",
  '  stack: |-',
  '    TestContext.<anonymous> (file://examples/signed.test.mjs:6:10)',
  '    Test.runInAsyncScope (node:async_hooks:214:14)',
];

function report(status: 'pass' | 'fail'): string {
  const failed = status === 'fail';
  return [
    'TAP version 13',
    '# Subtest: signed sum',
    `${failed ? 'not ok' : 'ok'} 1 - signed sum`,
    '  ---',
    '  duration_ms: 0.701875',
    "  type: 'test'",
    ...(failed ? failureFields : []),
    '  ...',
    '1..1',
    '# tests 1',
    '# suites 0',
    `# pass ${failed ? 0 : 1}`,
    `# fail ${failed ? 1 : 0}`,
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 40.068916',
    '',
  ].join('\n');
}

function withLeadingWrite(output: string): string {
  return output.replace(header, header + note);
}

function withDiagnostic(output: string, diagnostic = note): string {
  return output.replace('\n1..1\n', `\n${diagnostic}1..1\n`);
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function printing(stdout: Buffer, exitCode: number): WorkExecutor {
  return async () => ({ exitCode, signal: null, timedOut: false, stdout, stderr: Buffer.alloc(0), durationMs: 1 });
}

function passingRerun(command: readonly string[], baseSha: string): ReproCommandOutput {
  const stdout = Buffer.from(report('pass'));
  const stderr = Buffer.alloc(0);
  return {
    run: {
      command, exitCode: 0, timedOut: false, stdoutDigest: digest(stdout), stderrDigest: digest(stderr),
      baseSha, isolated: false, durationMs: 1,
    },
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
    missingDependencyWarning: false,
    execution: { status: 'success' },
  };
}

test('task reproduce records a Node test failure only when its report names the failed test', async (t) => {
  const fx = makeFixture(t, { 'signed.test.mjs': 'export {};\n' });
  const storePath = defaultWorkStorePath(fx.stateDir());
  const add = async (title: string) => {
    const added = await fx.run(['task', 'add', title, '--bug', '--owner', 'implementer']);
    assert.equal(added.code, 0, added.stderr);
  };
  const reproduce = async (id: string, stdout: Buffer, exitCode: number, command: readonly string[] = nodeTest) => {
    const result = await fx.run(['task', 'reproduce', id, '--json', '--', ...command], { workExecutor: printing(stdout, exitCode) });
    assert.equal(result.stderr, '');
    const reply: Reply = JSON.parse(result.stdout);
    const item = (await loadWorkStore(storePath)).items.find((entry) => entry.id === id);
    assert.ok(item);
    assert.equal(item.activeRun, undefined);
    return { code: result.code, reply, item };
  };
  const artifactsDir = workArtifactsDir(fx.stateDir(), 'task-1');
  const leading = Buffer.from(withLeadingWrite(report('fail')));
  const invalidUtf8 = Buffer.from(withDiagnostic(report('fail'), '# checked \xff\n'), 'latin1');
  const corrected = Buffer.from(withDiagnostic(report('fail')));

  await add('Fix signed sum');
  for (const [index, output] of [leading, invalidUtf8].entries()) {
    const refused = await reproduce('task-1', output, 1);
    assert.equal(refused.code, 1);
    assert.match(refused.reply.error ?? '', /does not identify a failed test/);
    assert.match(refused.reply.next, /t\.diagnostic\(\).*svega task reproduce task-1 -- node --test --test-reporter=tap/);
    assert.equal(refused.item.stage, 'created');
    assert.equal('repro' in refused.item, false);
    assert.equal(refused.item.reproAttempts, index + 1);
  }

  const recorded = await reproduce('task-1', corrected, 1);
  assert.equal(recorded.code, 0);
  assert.equal(recorded.item.stage, 'base-result-recorded');
  assert.equal(recorded.item.reproAttempts, 3);
  for (const [index, output] of [leading, invalidUtf8, corrected].entries()) {
    assert.deepEqual(readFileSync(join(artifactsDir, `repro-${index + 1}.stdout`)), output);
  }
  assert.ok('repro' in recorded.item && recorded.item.repro !== undefined);
  assert.equal(recorded.item.repro.expectation, 'fail');
  assert.equal(await matchRecordedFailure({
    recorded: recorded.item.repro,
    artifactsDir,
    attempt: recorded.item.reproAttempts,
    rerun: passingRerun(nodeTest, recorded.item.binding.baseSha),
    cwd: recorded.item.binding.worktreeRoot,
  }), true);

  await add('Fix ordinary sum');
  const passing = await reproduce('task-2', Buffer.from(withLeadingWrite(report('pass'))), 0);
  assert.equal(passing.code, 1);
  assert.equal(passing.reply.error, undefined);
  assert.match(passing.reply.next, /--reason cannot-reproduce/);
  assert.equal(passing.item.stage, 'created');
  const ordinary = await reproduce('task-2', Buffer.from(report('fail')), 1);
  assert.equal(ordinary.code, 0);
  assert.equal(ordinary.item.stage, 'base-result-recorded');
  assert.equal(ordinary.item.reproAttempts, 2);

  await add('Fix script sum');
  const script = await reproduce('task-3', leading, 1, ['node', 'signed.test.mjs']);
  assert.equal(script.code, 0);
  assert.equal(script.item.stage, 'base-result-recorded');
  assert.equal(script.item.reproAttempts, 1);
});
