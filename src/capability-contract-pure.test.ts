import assert from 'node:assert/strict';

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, writePack } from './capability-contract.test.fixture.js';

test('contract compares requests with a live controller under --api-cwd', async (t) => {
  const { root, repo, run } = fixture(t);
  const api = join(root, 'api');
  mkdirSync(api);
  writeFileSync(join(repo, 'client.js'), 'fetch("/items/123");\n');
  const controller = join(api, 'controller.ts');
  writeFileSync(controller, '@Controller("items")\nclass Items { @Get(":id") show() {} }\n');

  const args = ['contract', '--api-cwd', '../api', '--json'];
  assert.match(await run(args), /"checkedCalls": 1/);
  writeFileSync(controller, '@Controller("items")\nclass Items { @Post(":id") create() {} }\n');
  assert.match(await run(args, 1), /"kind": "method-not-found"/);
});

test('verify checks the source of an inherited command even when the repo overlay is approved', async (t) => {
  const { root, repo, git, run } = fixture(t);
  const pack = writePack(root, { verify: { command: 'printf "pack verifier ran"' } });
  writeFileSync(join(repo, 'browser.config.mjs'), 'export default {};\n');
  writeFileSync(join(repo, '.svega.json'), JSON.stringify({ verify: { config: './browser.config.mjs' } }));
  git('add', '.');
  git('commit', '-qm', 'Configure verification');
  await run(['pack', 'add', pack]);
  await run(['trust', 'approve']);

  const blocked = await run(['verify', '--json'], 1);
  assert.match(blocked, /trust approval/);
  assert.doesNotMatch(blocked, /"stdout"/);
  await run(['trust', 'add-source', pack]);
  assert.match(await run(['verify', '--json']), /"stdout": "pack verifier ran"/);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});

test('contract uses a trusted pack extractor and its bundled OpenAPI spec', async (t) => {
  const { root, repo, git, run } = fixture(t);
  const pack = writePack(root, { contract: {
    openApiSpec: './api.json', routeExtractor: `"${process.execPath}" "\${packDir}/routes.cjs"`,
  } });
  const marker = join(root, 'extractor-ran');
  const script = join(pack, 'routes.cjs');
  writeFileSync(script, `
    require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');
    process.stdout.write(JSON.stringify([{ method: 'GET', path: '/health' }]));
  `);
  writeFileSync(join(pack, 'api.json'), JSON.stringify({ openapi: '3.0.0', paths: { '/health': { get: {} } } }));
  writeFileSync(join(repo, 'client.js'), 'fetch("/health");\n');
  git('add', '.');
  git('commit', '-qm', 'Add client');
  await run(['pack', 'add', pack]);

  const args = ['contract', '--json'];
  assert.match(await run(args, 1), /trust approval/);
  assert.equal(existsSync(marker), false);
  assert.match(await run([...args, '--route-extractor', `"${process.execPath}" "${script}"`]), /"specDrift": \[\]/);
  rmSync(marker);
  await run(['trust', 'add-source', pack]);
  const report = await run(args);
  assert.match(report, /"checkedCalls": 1/);
  assert.match(report, /"specDrift": \[\]/);
  assert.equal(existsSync(marker), true);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});

test('baseline update scopes structured findings to the check that produced them', async (t) => {
  const { root, git, run } = fixture(t);
  const reports = join(root, 'reports');
  mkdirSync(reports);
  const parsers = ['sarif', 'eslint-json', 'vega-json', 'depcruise-json', 'tsc'];
  const pack = writePack(root, { checks: parsers.map((parser) => ({
    id: `report-${parser}`, parser,
    command: `"${process.execPath}" "\${packDir}/report.cjs" "${join(reports, parser)}"`,
  })) });
  writeFileSync(join(pack, 'report.cjs'), `
    process.stdout.write(require('node:fs').readFileSync(process.argv[2], 'utf8'));
    process.exitCode = 1;
  `);
  const ruleId = 'fixture-rule';
  const message = 'Fixture finding';
  const file = 'fixture.txt';
  const finding = { ruleId, file, severity: 'error', line: 1, message };
  const vega = (findings: readonly object[]) => writeFileSync(join(reports, 'vega-json'), JSON.stringify({ findings }));
  vega([finding]);
  writeFileSync(join(reports, 'sarif'), JSON.stringify({ version: '2.1.0', runs: [{ results: [{
    ruleId, level: 'error', message: { text: message },
    locations: [{ physicalLocation: { artifactLocation: { uri: file } } }],
  }] }] }));
  writeFileSync(join(reports, 'eslint-json'), JSON.stringify([{
    filePath: file, messages: [{ ruleId, severity: 2, message, line: 1 }],
  }]));
  writeFileSync(join(reports, 'depcruise-json'), JSON.stringify({ summary: { violations: [{
    from: file, to: 'other.txt', rule: { name: ruleId, severity: 'error' },
  }] } }));
  writeFileSync(join(reports, 'tsc'), `${file}(1,1): error TS2322: ${message}\n`);

  await run(['pack', 'add', pack]);
  await run(['trust', 'add-source', pack]);
  const args = ['check', '--json'];
  assert.equal(((await run(args, 1)).match(/"status": "fail"/g) ?? []).length, parsers.length + 1);
  assert.match(await run(['baseline', '--update']), /5 fingerprints/);
  const baselined = await run(args);
  assert.equal((baselined.match(/"suppressedBaselineCount": 1/g) ?? []).length, parsers.length);

  vega([finding, { ...finding, line: 2 }]);
  const rejected = await run(args, 1);
  assert.equal((rejected.match(/"ruleId": "fixture-rule"/g) ?? []).length, 1);
  assert.match(rejected, /"line": 2/);
  assert.equal((rejected.match(/"suppressedBaselineCount": 1/g) ?? []).length, parsers.length);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});
