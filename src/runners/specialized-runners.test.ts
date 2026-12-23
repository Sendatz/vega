import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';

import { createRequire } from 'node:module';

import { join, sep } from 'node:path';

import { test } from 'node:test';

import { Script } from 'node:vm';

import { formatContractReportText, runContractCheck } from './contract.js';

import { formatVerifyReportText, runUiVerify } from './verify.js';

import { fixture } from './specialized-runners.test.fixture.js';

const localRequire = createRequire(import.meta.url);

function runSimpleEsmScript(scriptPath: string, env: NodeJS.ProcessEnv): string {
  let stdout = '';
  const source = readFileSync(scriptPath, 'utf8').replace(
    /^\s*import\s+\{([^}]+)\}\s+from\s+(['"][^'"]+['"])\s*;?/gm,
    'const {$1} = require($2);',
  );
  const fakeProcess = {
    env: { ...env },
    stdout: {
      write: (chunk: string | Uint8Array) => {
        stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      },
    },
  };
  const fn = new Script(`(function(require, process) {\n${source}\n})`, { filename: scriptPath }).runInThisContext() as (
    req: NodeRequire,
    proc: unknown,
  ) => void;
  fn(localRequire, fakeProcess);
  return stdout;
}

test('Contract merges trusted extractor output with live routes and rejects invalid JSON', async (t) => {
  const { root, worktreeRoot: clientRoot, cachePaths } = await fixture(t);
  const apiRoot = join(root, 'api');
  await mkdir(apiRoot);
  await writeFile(join(apiRoot, 'server.js'), "app.get('/native', handler);");
  await writeFile(join(clientRoot, 'client.ts'), "fetch('/native'); axios.post('/extracted/42');");
  const extractor = join(apiRoot, 'routes.mjs');
  const command = [process.execPath, 'routes.mjs'].map((part) => JSON.stringify(part)).join(' ');
  await writeFile(extractor, 'process.stdout.write(JSON.stringify([{ method: "POST", path: "/extracted/:id" }]));');
  const executor = async (_cmd: string, cwd: string) => runSimpleEsmScript(join(cwd, 'routes.mjs'), process.env);
  const options = { clientRoot, apiRoot, cachePaths, contract: { routeExtractor: command }, executor };
  const trusted = { ...options, trustStatus: 'trusted' as const };
  assert.deepEqual(await runContractCheck(trusted), { status: 'pass', checkedCalls: 2, findings: [] });
  assert.match(formatContractReportText(await runContractCheck(options)), /trust/i);
  await writeFile(extractor, 'process.stdout.write("{}");');
  assert.match(formatContractReportText(await runContractCheck(trusted)), /expected.*route.*array/i);
});

test('Playwright previews and runs trusted pack commands with cache evidence and pack environment', async (t) => {
  const { root, worktreeRoot, cachePaths } = await fixture(t);
  const script = join(root, 'run with spaces.mjs');
  await writeFile(script, [
    "import { writeFileSync } from 'node:fs';",
    'writeFileSync(process.env.SVEGA_REPORT_PATH, JSON.stringify([process.env.TEST_ENV, process.env.SVEGA_SPEC_FILTER]));',
  ].join('\n'));
  const command = [process.execPath, script].map((part) => JSON.stringify(part)).join(' ');
  const options = {
    worktreeRoot, cachePaths, specFilter: 'one spec',
    packConfig: { command, env: { TEST_ENV: 'from-pack', SVEGA_REPORT_PATH: join(worktreeRoot, 'unsafe.json') } },
  };
  const trusted = { ...options, trustStatus: 'trusted' as const };
  const preview = await runUiVerify({
    ...trusted, dryRun: true, executor: async () => assert.fail('Dry runs must never execute the pack command'),
  });
  assert.equal(preview.status, 'dry-run');
  assert.equal(preview.command, command);
  assert.deepEqual((await readdir(root)).sort(), ['run with spaces.mjs', 'target']);
  const blocked = await runUiVerify({
    ...options, executor: async () => assert.fail('Untrusted pack commands must never execute'),
  });
  assert.equal(blocked.status, 'error');
  assert.match(formatVerifyReportText(blocked), /trust/);
  const report = await runUiVerify({
    ...trusted,
    executor: async (_cmd, _args, _cwd, env) => ({
      exitCode: 0,
      stdout: runSimpleEsmScript(script, env),
      stderr: '',
    }),
  });
  assert.equal(report.status, 'pass');
  assert.match(formatVerifyReportText(report), /^Verify pass\n/);
  const dryCustom = await runUiVerify({ ...trusted, dryRun: true });
  assert.match(formatVerifyReportText(dryCustom), /^Verify dry-run\n/);
  assert.ok(report.reportPath.startsWith(cachePaths.evidenceDir + sep));
  assert.deepEqual(JSON.parse(await readFile(report.reportPath, 'utf8')), ['from-pack', 'one spec']);
  assert.deepEqual(await readdir(worktreeRoot), []);
});
