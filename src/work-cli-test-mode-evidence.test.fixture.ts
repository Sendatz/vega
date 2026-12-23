import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { inProcessCliWorkExecutor, shellScript } from './cli-test-runner.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';
import { immediateWorkExecResult, markImmediateWorkExecutor, type WorkExecutor } from './runners/work.js';
import type { GateFailure, GateProof, WorkStore } from './types.js';
import type { RepoFixture } from './work-cli.test.fixture.js';

export const calc = 'export function add(a, b) { return a + b; }\n';
export const files = {
  'package.json': '{"type":"module"}\n',
  'calc.js': calc,
  'calc.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { add } from './calc.js';
test('adds two numbers', () => assert.equal(add(2, 3), 5));
`,
  'skip.test.mjs': "import test from 'node:test';\ntest.skip('not exercised');\n",
  'fail.test.mjs': "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('fails', () => assert.equal(1, 2));\n",
};
export const modes = {
  behavior: { command: 'node --test calc.test.mjs' },
  skipped: { command: 'node --test skip.test.mjs' },
  syntax: { command: 'node --check calc.js' },
  unrecognized: { command: 'node -e "process.stdout.write(\'ok\\\\n\')"' },
  failing: { command: 'node --test fail.test.mjs' },
};

const syntaxCheckExecutor: WorkExecutor = markImmediateWorkExecutor((command, args, options) => {
  const script = shellScript(command, args) ?? '';
  const evaluated = /^node -e "(.*)"$/.exec(script)?.[1];
  if (evaluated !== undefined) {
    return inProcessCliWorkExecutor(process.execPath, ['-e', evaluated.replaceAll('\\\\', '\\')], options);
  }
  const checked = /^node --check ([\w.]+)$/.exec(script)?.[1];
  if (checked === undefined) return inProcessCliWorkExecutor(command, args, options);
  let error = '';
  try {
    new vm.Script(readFileSync(join(options.cwd, checked), 'utf8').replace(/^export /gm, ''), { filename: checked });
  } catch (cause) {
    error = `${String(cause)}\n`;
  }
  return immediateWorkExecResult({
    exitCode: error === '' ? 0 : 1, signal: null, timedOut: false,
    stdout: Buffer.alloc(0), stderr: Buffer.from(error), durationMs: 0,
  });
});

export async function cli(fx: RepoFixture, ...args: string[]) {
  return fx.run(args, { workExecutor: syntaxCheckExecutor });
}

export async function succeed(fx: RepoFixture, ...args: string[]) {
  const result = await cli(fx, ...args);
  assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result;
}

export async function addPack(fx: RepoFixture, content: Record<string, unknown>) {
  const pack = join(fx.root, 'pack');
  mkdirSync(pack);
  writeFileSync(join(pack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'evidence', name: 'evidence', scope: 'project', ...content,
  }));
  await succeed(fx, 'pack', 'add', pack);
  await succeed(fx, 'trust', 'add-source', pack);
}

export function storedTask(fx: RepoFixture, id: string) {
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as WorkStore;
  const item = store.items.find((entry) => entry.id === id);
  assert.ok(item);
  return item as typeof item & { readonly gate?: GateProof; readonly lastGate?: GateFailure };
}

export async function startTask(fx: RepoFixture, id: string, change: Record<string, string>) {
  await succeed(fx, 'task', 'add', `Change ${id}`, '--change', '--owner', 'worker');
  return async () => {
    const worktree = storedTask(fx, id).binding.worktreeRoot;
    for (const [file, content] of Object.entries(change)) writeFileSync(join(worktree, file), content);
    fx.git(worktree, 'add', '.');
    fx.git(worktree, 'commit', '-m', `change ${id}`);
  };
}
