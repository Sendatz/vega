import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import type { GateReport, ReadinessReport } from './types.js';

const asserted = 'export const size = (value?: string): number => value!.length;\n';

test('check reuses one root listing and manifest per call and reads them again on the next call', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-check-inputs-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const manifest = join(repo, 'package.json');
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    NODE_OPTIONS: '',
  };
  initCommittedGitRepo(repo, {
    'package.json': '{"private":true,"workspaces":["first"],"devDependencies":{"typescript":"6.0.0"}}\n',
    'first/size.ts': asserted,
    'second/size.ts': asserted,
    'second/tsconfig.json': '{"compilerOptions":{"lib":["es5"],"types":[]},"files":["size.ts"]}\n',
    'third/size.ts': asserted,
  }, 'Add workspaces');

  const realList = fs.readdirSync;
  const realRead = fs.readFileSync;
  let changeListing = true;
  let changeManifest = true;
  t.mock.method(fs, 'readdirSync', (...args: unknown[]) => {
    const entries: unknown = Reflect.apply(realList, fs, args);
    if (changeListing && resolve(String(args[0])) === repo) {
      changeListing = false;
      writeFileSync(join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - second\n');
    }
    return entries;
  });
  t.mock.method(fs, 'readFileSync', (...args: unknown[]) => {
    const contents: unknown = Reflect.apply(realRead, fs, args);
    if (changeManifest && resolve(String(args[0])) === manifest) {
      changeManifest = false;
      writeFileSync(manifest, '{"private":true,"workspaces":["third"],"dependencies":{"@modelcontextprotocol/sdk":"1.0.0"}}\n');
    }
    return contents;
  });
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();

  const check = async () => {
    const result = await runCliInProcess(
      ['check', '--full', '--base', 'HEAD', '--json', '--cwd', repo, '--home', home],
      { cwd: repo, env },
    );
    const report: GateReport & { readonly readiness: ReadinessReport } = JSON.parse(result.stdout);
    return {
      stack: report.stack,
      typecheck: report.checks.find(({ tool }) => tool === 'tsc')?.status,
      typecheckEffective: report.readiness.gate.effective.includes('tsc'),
      files: report.checks.filter(({ tool }) => tool === 'policy').flatMap(({ blocking }) => blocking.map(({ file }) => file)),
    };
  };

  assert.deepEqual(await check(), { stack: 'node-ts', typecheck: 'skip', typecheckEffective: false, files: ['first/size.ts'] });
  assert.deepEqual(await check(), { stack: 'mcp', typecheck: 'pass', typecheckEffective: true, files: ['second/size.ts'] });
});
