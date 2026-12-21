import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { resolveCacheRoot } from './core/cache.js';
import type { PreparedMissionRun } from './runners/mission.js';

describe('mission-native', { concurrency: 2 }, () => {
test('native mission gate launches the unit run once with mission process limits', async (t) => {
  const { options, prepareInProcess, invoke, launches } = recordedNativeFixture(t);
  const prepared = await prepareInProcess('mission', 'prepare', '--prompt', 'Verify native limits', '--test-mode', 'unit', ...options);
  assert.equal(prepared.code, 0, prepared.stderr || prepared.stdout);
  const plan: PreparedMissionRun = JSON.parse(prepared.stdout);
  const job = plan.jobs[0];
  assert.ok(job);
  const gate = await invoke('mission', 'gate', plan.runId, job.jobId, ...options);
  assert.equal(gate.code, 0, gate.stderr || gate.stdout);
  assert.deepEqual(launches(), [{ timeout: 1_800_000, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL' }]);
});

test('ordinary unit run keeps its default process limits', async (t) => {
  const { options, invoke, launches } = recordedNativeFixture(t);
  const result = await invoke('test', '--mode', 'unit', ...options);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.deepEqual(launches(), [{ timeout: null, maxBuffer: 16 * 1024 * 1024, killSignal: null }]);
});
});

function recordedNativeFixture(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'svega-native-limits-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const log = join(root, 'launches.jsonl');
  const recorder = join(root, 'record.mjs');
  mkdirSync(cwd);
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.codex'));
  writeFileSync(recorder, `import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
const original = childProcess.execFile;
const record = (args, options) => {
  if (!Array.isArray(args) || !args.includes('--test')) return;
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({
    timeout: options?.timeout ?? null, maxBuffer: options?.maxBuffer ?? null, killSignal: options?.killSignal ?? null,
  }) + '\\n');
};
childProcess.execFile = (file, args, options, ...rest) => {
  record(args, options);
  return original(file, args, options, ...rest);
};
childProcess.execFile[promisify.custom] = (file, args, options) => {
  record(args, options);
  return original[promisify.custom](file, args, options);
};
syncBuiltinESMExports();
`);
  initCommittedGitRepo(cwd, {
    'package.json': JSON.stringify({ type: 'commonjs' }),
    'native.test.cjs': "require('node:test').test('native mission limits', () => {});\n",
  }, 'Add native limits test');
  const executable = fileURLToPath(new URL('./cli.js', import.meta.url));
  const env = {
    PATH: `${dirname(process.execPath)}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const prepareInProcess = (...args: string[]) => runCliInProcess(args, { cwd, env });
  const invoke = (...args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((res) => {
    execFile(process.execPath, ['--import', pathToFileURL(recorder).href, executable, ...args],
      { cwd, encoding: 'utf8', env: { ...env, NODE_COMPILE_CACHE: join(resolveCacheRoot(), 'v8-compile-cache') } },
      (err, stdout, stderr) => {
        const code = err && 'code' in err && typeof err.code === 'number' ? err.code : (err ? 1 : 0);
        res({ code, stdout, stderr });
      });
  });
  const launches = (): unknown[] => readFileSync(log, 'utf8').trim().split('\n').map((line): unknown => JSON.parse(line));
  return { options: ['--cwd', cwd, '--home', home, '--json'], prepareInProcess, invoke, launches };
}
