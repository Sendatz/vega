import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import vm from 'node:vm';
import { inProcessCliWorkExecutor, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { resolveRepoStateDir } from './core/cache.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import { fixture, recordArgs } from './inverted-pyramid.test.fixture.js';
import { immediateWorkExecResult, markImmediateWorkExecutor, type WorkExecResult, type WorkExecutor } from './runners/work.js';

export { fixture, recordArgs };

type GhOptions = Parameters<WorkExecutor>[2];
type GhScript = (require: (id: string) => unknown, process: unknown) => void;

const nodeRequire = createRequire(import.meta.url);

function evaluateRead(script: GhScript, args: readonly string[], { cwd, env }: GhOptions): string | undefined {
  let output = '';
  const modules: Record<string, unknown> = {
    'node:child_process': {
      execFileSync: (command: string, gitArgs: readonly string[], options: { readonly cwd: string; readonly encoding: 'utf8' }) => {
        assert.equal(command, 'git');
        return tryExecGitSyncInProcess(options.cwd, gitArgs, env) ?? execFileSync(command, gitArgs, { ...options, env });
      },
    },
    'node:fs': {
      existsSync,
      writeFileSync: () => assert.fail('A GitHub read must not write'),
      writeSync: (_fd: number, text: string) => { output += text; },
    },
  };
  try {
    script((id) => modules[id] ?? nodeRequire(id), { cwd: () => cwd, env, argv: ['node', 'gh', ...args] });
    return output;
  } catch {
    return undefined;
  }
}

function repeatedReadExecutor(scriptPath: string): WorkExecutor {
  let script: GhScript | undefined;
  const shimResults = new Map<string, WorkExecResult>();
  return markImmediateWorkExecutor((command, args, options) => {
    const runShim = () => inProcessCliWorkExecutor(command, args, options);
    if (command !== 'gh' || (args[0] === 'pr' && args[1] === 'merge')) return runShim();
    if (script === undefined) {
      if (!existsSync(scriptPath)) return runShim();
      script = new vm.Script(`(function(require, process) {\n${readFileSync(scriptPath, 'utf8')}\n})`, { filename: scriptPath })
        .runInThisContext() as GhScript;
    }
    const expected = evaluateRead(script, args, options);
    if (expected === undefined) return runShim();
    const key = JSON.stringify([args, expected]);
    const proven = shimResults.get(key);
    if (proven !== undefined) return immediateWorkExecResult(proven);
    return runShim().then((result) => {
      if (result.exitCode === 0 && isDeepStrictEqual(JSON.parse(result.stdout.toString('utf8')), JSON.parse(expected))) {
        shimResults.set(key, result);
      }
      return result;
    });
  });
}

export function ghFixture(t: TestContext) {
  const main = fixture(t);
  const workExecutor = repeatedReadExecutor(join(main.root, 'bin', 'gh-fallback.cjs'));
  const cli = (...args: string[]) =>
    runCliInProcess(['--cwd', main.cwd, ...args], { cwd: main.cwd, env: main.env, workExecutor });
  const json = async (args: readonly string[], code = 0): Promise<unknown> => {
    const result = await cli(...args, '--json');
    assert.equal(result.status, code, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const resetGh = () => {
    rmSync(join(main.root, 'merged'));
    const evidence = resolveRepoStateDir(join(main.cwd, '.git'), main.env);
    rmSync(join(evidence, 'landing-attempts'), { recursive: true, force: true });
  };
  return { ...main, cli, json, resetGh };
}
