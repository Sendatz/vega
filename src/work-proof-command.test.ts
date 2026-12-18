import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

const header = "const test = require('node:test');\nconst assert = require('node:assert/strict');\n";
const original = header + "test('the answer is correct', () => assert.equal(require('./answer.js'), 42));\n";
const replacement = header + "test('unrelated arithmetic', () => assert.equal(2 + 2, 4));\n";

test('run-checks requires a matching Node test rerun and intact red evidence', async (context) => {
  const cases = [
    { name: 'matching assertion', spec: original, damage: undefined, passed: true },
    { name: 'replacement assertion', spec: replacement, damage: undefined, passed: false },
    { name: 'changed red artifact', spec: original, damage: 'changed', passed: false },
    { name: 'missing red artifact', spec: original, damage: 'missing', passed: false },
  ] as const;

  for (const scenario of cases) {
    const fixture = makeFixture(context, { 'answer.js': 'module.exports = 41;\n', 'spec.cjs': original });
    await fixture.run(['task', 'add', 'Fix answer', '--bug', '--owner', 'builder']);
    const command = [process.execPath, '--test', '--test-reporter=tap', 'spec.cjs'];
    const red = await fixture.run(['task', 'reproduce', 'task-1', '--json', '--', ...command]);
    assert.equal(red.code, 0, red.stderr + red.stdout);
    const storePath = defaultWorkStorePath(fixture.stateDir());
    const recorded = JSON.parse(readFileSync(storePath, 'utf8')).items[0] as { reproAttempts: number; binding: { worktreeRoot: string } };
    const artifactDir = join(fixture.stateDir(), 'work', 'task-1');
    const stdout = join(artifactDir, `repro-${recorded.reproAttempts}.stdout`);
    if (scenario.damage === 'changed') writeFileSync(stdout, 'changed');
    if (scenario.damage === 'missing') rmSync(stdout);
    writeFileSync(join(recorded.binding.worktreeRoot, 'answer.js'), 'module.exports = 42;\n');
    writeFileSync(join(recorded.binding.worktreeRoot, 'spec.cjs'), scenario.spec);
    fixture.git(recorded.binding.worktreeRoot, 'add', '-A');
    fixture.git(recorded.binding.worktreeRoot, 'commit', '-m', 'fix answer');

    const green = await fixture.run(['task', 'run-checks', 'task-1', '--json']);
    const current = JSON.parse(readFileSync(storePath, 'utf8')) as { items: { stage: string; lastGate?: { failing?: readonly string[] } }[] };
    const result = current.items[0];
    assert.equal(green.code === 0 && result?.stage === 'checks-passed', scenario.passed, `${scenario.name}: ${green.stderr}${green.stdout}`);
    if (!scenario.passed) assert.ok(result?.lastGate?.failing?.some((failure) => failure.startsWith('repro:')), scenario.name);
  }
});
