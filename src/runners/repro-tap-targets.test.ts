import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { nodeReproTapTargets } from './repro-tap-targets.js';
import { workspaceFiles, type NamesFile } from './report-files.js';
import { classifyTestExecution } from './test-evidence.js';

const imports = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n";

async function fixture(context: test.TestContext, files: Readonly<Record<string, string>>): Promise<string> {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const directory = mkdtempSync(join(root, 'svega-repro-tap-targets-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) writeFileSync(join(directory, name), source, { flag: 'wx' });
  return directory;
}

function run(directory: string, file: string, code = 0): string {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };
  for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], {
    cwd: directory,
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, code, result.stdout + result.stderr);
  return result.stdout;
}

function evidence(directory: string, output: string, exitCode: number) {
  return classifyTestExecution({
    exitCode,
    stdout: output,
    stderr: '',
    workspace: { cwd: directory, root: directory },
  });
}

function targets(output: string, execution: ReturnType<typeof evidence>, namesFile: NamesFile = () => false) {
  return nodeReproTapTargets(output, execution, namesFile);
}

test('reads actual Node TAP assertion failures and passing leaf names', async (context) => {
  const directory = await fixture(context, {
    'red.test.mjs': imports + "test('first assertion', () => assert.equal(1, 2));\ntest('second assertion', () => assert.deepEqual({ a: 1 }, { a: 2 }));\n",
    'green.test.mjs': imports + "test('first pass', () => assert.equal(1, 1));\ntest('second pass', () => {});\n",
  });
  const red = run(directory, 'red.test.mjs', 1);
  const green = run(directory, 'green.test.mjs');
  assert.deepEqual(targets(red, evidence(directory, red, 1)), ['first assertion', 'second assertion'], JSON.stringify(evidence(directory, red, 1)) + '\n' + red);
  assert.deepEqual(targets(green, evidence(directory, green, 0)), ['first pass', 'second pass']);
});

test('skipped and extra passing targets do not enter the result', async (context) => {
  const directory = await fixture(context, {
    'tests.test.mjs': imports + "test('passing', () => {});\ntest.skip('skipped', () => {});\n",
  });
  const output = run(directory, 'tests.test.mjs');
  assert.deepEqual(targets(output, evidence(directory, output, 0)), ['passing']);
});

test('rejects unsupported nested fixtures and ambiguous or incomplete reports', async (context) => {
  const directory = await fixture(context, {
    'nested.test.mjs': imports + "test('outer', async () => { await test('inner', () => assert.equal(1, 2)); });\n",
    'missing.test.mjs': "import test from 'node:test';\nimport 'svega-module-that-does-not-exist';\ntest('never', () => {});\n",
    'exit.test.mjs': 'process.exitCode = 1;\n',
    'duplicate.test.mjs': imports + "test('same', () => {});\ntest('same', () => {});\n",
    'plain.test.mjs': imports + "test('plain', () => {});\n",
  });
  const nested = run(directory, 'nested.test.mjs', 1);
  const missing = run(directory, 'missing.test.mjs', 1);
  const exit = run(directory, 'exit.test.mjs', 1);
  const duplicate = run(directory, 'duplicate.test.mjs');
  const pass = run(directory, 'plain.test.mjs');
  assert.equal(targets(nested, evidence(directory, nested, 1)), undefined);
  assert.equal(targets(missing, evidence(directory, missing, 1)), undefined);
  assert.equal(targets(exit, evidence(directory, exit, 1)), undefined);
  assert.equal(targets(duplicate, evidence(directory, duplicate, 0)), undefined);
  assert.equal(targets(pass, evidence(directory, pass, 0), (name) => name === 'plain'), undefined);
  for (const altered of [
    pass.slice(0, pass.indexOf('# duration_ms')),
    pass.replace('1..1', '1..2'),
    pass.replace('# Subtest: plain', '# Subtest: renamed'),
    pass.replace('ok 1 - plain', 'ok 2 - plain'),
    pass.replace('# pass 1', '# pass 2'),
    pass + pass,
  ]) {
    assert.equal(targets(altered, evidence(directory, altered, 0)), undefined);
  }
});

test('rejects assertion targets whose escaped TAP names collide with extensionless files', async (context) => {
  const directory = await fixture(context, {
    'escaped.test.mjs': imports + "test('file#one', () => assert.fail());\ntest('file\\\\one', () => assert.fail());\n",
    'file#one': '',
    'file\\one': '',
  });
  const output = run(directory, 'escaped.test.mjs', 1);
  assert.equal(targets(output, evidence(directory, output, 1), workspaceFiles({ cwd: directory, root: directory })), undefined);
});

test('accepts escaped punctuation targets without file collisions on red and green reports', async (context) => {
  const directory = await fixture(context, {
    'red.test.mjs': imports + "test('punctuation#red', () => assert.fail());\ntest('backslash\\\\red', () => assert.fail());\n",
    'green.test.mjs': imports + "test('punctuation#green', () => {});\ntest('backslash\\\\green', () => {});\n",
  });
  const red = run(directory, 'red.test.mjs', 1);
  const green = run(directory, 'green.test.mjs');
  assert.deepEqual(targets(red, evidence(directory, red, 1)), ['punctuation\\#red', 'backslash\\\\red']);
  assert.deepEqual(targets(green, evidence(directory, green, 0)), ['punctuation\\#green', 'backslash\\\\green']);
});

test('rejects file-like assertions after report lookup exhaustion', async (context) => {
  const entries: Record<string, string> = {
    'many.test.mjs': imports + Array.from({ length: 256 }, (_, index) => `test('pass-${index}', () => {});`).join('\n')
      + "\ntest('fileone', () => assert.fail());\n",
    fileone: '',
  };
  const directory = await fixture(context, entries);
  const output = run(directory, 'many.test.mjs', 1);
  assert.equal(targets(output, evidence(directory, output, 1), workspaceFiles({ cwd: directory, root: directory })), undefined);
});

test('rejects 255 passing points followed by an assertion matching an extensionless file', async (context) => {
  const entries: Record<string, string> = {
    'many.test.mjs': imports + Array.from({ length: 255 }, (_, index) => `test('pass-${index}', () => {});`).join('\n')
      + "\ntest('file255', () => assert.fail());\n",
    file255: '',
  };
  const directory = await fixture(context, entries);
  const output = run(directory, 'many.test.mjs', 1);
  const files = workspaceFiles({ cwd: directory, root: directory });
  const seen = new Map<string, boolean>();
  const exhaustedAtBoundary: NamesFile = (name, whenExhausted = true) => {
    const cached = seen.get(name);
    if (cached !== undefined) return cached;
    if (seen.size >= 255) return whenExhausted;
    const result = files(name, whenExhausted);
    seen.set(name, result);
    return result;
  };
  assert.equal(targets(output, evidence(directory, output, 1), exhaustedAtBoundary), undefined);
});

test('rejects red target labels that masquerade as TAP directives', async (context) => {
  const directory = await fixture(context, {
    'failure.test.mjs': imports + "test('target', () => assert.fail());\n",
  });
  const output = run(directory, 'failure.test.mjs', 1);
  for (const directive of ['# skip', '#TODO']) {
    const altered = output.replaceAll('# Subtest: target', `# Subtest: target ${directive}`)
      .replaceAll('not ok 1 - target', `not ok 1 - target ${directive}`);
    assert.equal(targets(altered, evidence(directory, altered, 1)), undefined);
  }
});
