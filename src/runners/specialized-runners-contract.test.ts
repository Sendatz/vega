import assert from 'node:assert/strict';

import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';

import { join, sep } from 'node:path';

import { test } from 'node:test';

import { mergePolicyPacks } from '../core/policy-pack.js';

import { formatContractReportText, runContractCheck } from './contract.js';

import { formatVerifyReportText, runUiVerify } from './verify.js';

import { fixture } from './specialized-runners.test.fixture.js';

test('OpenAPI changed-file scope skips deletions, unselected files and paths outside the client', async (t) => {
  const { root, worktreeRoot: clientRoot, cachePaths } = await fixture(t);
  const openApiSpecPath = 'api.json';
  await writeFile(join(clientRoot, openApiSpecPath), JSON.stringify({ openapi: '3.0.3', paths: { '/pets': { get: {} } } }));
  await writeFile(join(clientRoot, 'selected.ts'), "fetch('/pets');");
  await writeFile(join(clientRoot, 'unselected.js'), "fetch('/unused');");
  await writeFile(join(root, 'outside.ts'), "fetch('/outside');");
  await symlink(join(root, 'outside.ts'), join(clientRoot, 'link.ts'));
  const options = { clientRoot, openApiSpecPath, cachePaths, changedFiles: [
    'deleted.ts', 'selected.ts', join(clientRoot, 'selected.ts'), '../outside.ts', 'link.ts',
  ] };
  assert.deepEqual(await runContractCheck(options), { status: 'pass', checkedCalls: 1, findings: [] });
  await writeFile(join(clientRoot, openApiSpecPath), '{"openapi":"2.0"}');
  const invalid = await runContractCheck(options);
  assert.equal(invalid.status, 'error');
  assert.match(formatContractReportText(invalid), /OpenAPI 3\.x/);
});

test('OpenAPI resolves JSON path-item references from the document and local files', async (t) => {
  const { worktreeRoot: clientRoot, cachePaths } = await fixture(t);
  const openApiSpecPath = 'api.json';
  await writeFile(join(clientRoot, openApiSpecPath), JSON.stringify({
    openapi: '3.1.0',
    paths: {
      '/orders/{id}': { $ref: '#/components/pathItems/Order~1Item' },
      '/orders': { $ref: './operations.json#/orders' },
    },
    components: { pathItems: { 'Order/Item': { get: {} } } },
  }));
  await writeFile(join(clientRoot, 'operations.json'), JSON.stringify({ orders: { post: {} } }));
  await writeFile(join(clientRoot, 'client.js'), "fetch('/orders/1'); axios.post('/orders');");
  assert.deepEqual(await runContractCheck({ clientRoot, openApiSpecPath, cachePaths }), {
    status: 'pass', checkedCalls: 2, findings: [],
  });
});

test('OpenAPI 3.2 checks custom methods at their operation server paths', async (t) => {
  const { worktreeRoot: clientRoot, cachePaths } = await fixture(t);
  const openApiSpecPath = 'api.json';
  await writeFile(join(clientRoot, openApiSpecPath), JSON.stringify({
    openapi: '3.2.0', servers: [{ url: '/global' }], paths: {
      '/files': {
        servers: [{ url: '/files-api' }],
        get: {},
        additionalOperations: { COPY: { servers: [{ url: '/copy-api' }] } },
      },
    },
  }));
  await writeFile(join(clientRoot, 'client.mjs'), [
    "fetch('/files-api/files');",
    "fetch('/copy-api/files', { method: 'COPY' });",
    "fetch('/files-api/files', { method: 'COPY' });",
  ].join('\n'));
  const report = await runContractCheck({ clientRoot, openApiSpecPath, cachePaths });
  assert.deepEqual(report.findings, [
    { file: 'client.mjs', line: 3, path: '/files-api/files', method: 'COPY', kind: 'method-not-found', allowedMethods: ['GET'] },
  ]);
});

test('Contract scans live controllers and mounted routers without executing backend source', async (t) => {
  const { root, worktreeRoot: clientRoot, cachePaths } = await fixture(t);
  const apiRoot = join(root, 'server');
  await mkdir(apiRoot);
  await writeFile(join(apiRoot, 'controller.ts'), [
    'throw new Error("source is parsed only");',
    "@Controller('pets')",
    'class Pets {',
    "  @Get(':petId') find() {}",
    '  @Post() create() {}',
    "  @Patch(':petId') update() {}",
    '}',
  ].join('\n'));
  await writeFile(join(apiRoot, 'server.ts'), [
    "app.setGlobalPrefix('api/v2');",
    "app.use('/hooks', router);",
    "router.put('/jobs/:jobId', handler);",
    "router.delete('/jobs/:jobId', handler);",
    "app.get('/health', handler);",
    "// app.get('/unused', handler);",
  ].join('\n'));
  await writeFile(join(clientRoot, 'client.ts'), [
    "fetch('/api/v2/pets/42');",
    "axios.post('/api/v2/pets');",
    "axios.patch('/api/v2/pets/42');",
    "axios.put('/hooks/jobs/42');",
    "axios.delete('/hooks/jobs/42');",
    "fetch('/health');",
    "fetch('/unused');",
  ].join('\n'));
  const options = { clientRoot, apiRoot, cachePaths };
  const report = await runContractCheck(options);
  assert.equal(report.status, 'fail');
  assert.equal(report.checkedCalls, 7);
  assert.deepEqual(report.findings.map(({ kind, path }) => [kind, path]), [['path-not-found', '/unused']]);
});

test('Contract applies Fastify registration prefixes to lexically scoped routes', async (t) => {
  const { root, worktreeRoot: clientRoot, cachePaths } = await fixture(t);
  const apiRoot = join(root, 'api');
  await mkdir(apiRoot);
  await writeFile(join(apiRoot, 'fastify.js'), [
    "fastify.get('/root', handler);",
    'fastify.register(async (instance) => {',
    "  instance.get('/status', handler);",
    '  instance.register((nested) => {',
    "    nested.post('/jobs', handler);",
    "  }, { prefix: '/nested' });",
    "}, { prefix: '/api' });",
  ].join('\n'));
  await writeFile(join(clientRoot, 'client.ts'), [
    "fetch('/root');", "fetch('/api/status');", "axios.post('/api/nested/jobs');", "fetch('/status');",
  ].join('\n'));
  const report = await runContractCheck({ clientRoot, apiRoot, cachePaths });
  assert.deepEqual(report.findings.map(({ path }) => path), ['/status']);
});

test('Contract reports client mismatches and OpenAPI drift against the same live backend', async (t) => {
  const { root, worktreeRoot: clientRoot, cachePaths } = await fixture(t);
  const apiRoot = join(root, 'api');
  await mkdir(apiRoot);
  await writeFile(join(apiRoot, 'server.js'), [
    "app.get('/api/pets/:petId', handler);",
    "app.post('/api/pets', handler);",
  ].join('\n'));
  await writeFile(join(clientRoot, 'swagger.json'), JSON.stringify({
    openapi: '3.1.0', servers: [{ url: '/api' }], paths: { '/pets/{id}': { get: {}, delete: {} } },
  }));
  await writeFile(join(clientRoot, 'client.ts'), "fetch('/api/pets/42'); axios.delete('/api/pets/42');");
  const report = await runContractCheck({ clientRoot, apiRoot, cachePaths });
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.findings.map(({ kind, method }) => [kind, method]), [['method-not-found', 'DELETE']]);
  assert.deepEqual(report.specDrift, [
    { kind: 'missing-from-backend', method: 'DELETE', path: '/api/pets/{id}' },
    { kind: 'missing-from-spec', method: 'POST', path: '/api/pets' },
  ]);
  assert.match(formatContractReportText(report), /client\.ts:1.*DELETE.*allowed methods: GET/);
  assert.match(formatContractReportText(report), /POST \/api\/pets.*absent from the spec/);
  const configured = await runContractCheck({ clientRoot, cachePaths, contract: { openApiSpec: 'swagger.json' } });
  assert.equal(configured.status, 'pass');
});

test('Contract discovers Swagger 2 base paths when measuring spec drift', async (t) => {
  const { root, worktreeRoot: clientRoot, cachePaths } = await fixture(t);
  const apiRoot = join(root, 'api');
  await mkdir(apiRoot);
  await writeFile(join(apiRoot, 'server.js'), "app.get('/api/pets/:petId', handler);");
  await writeFile(join(clientRoot, 'swagger.json'), JSON.stringify({
    swagger: '2.0', basePath: '/api', paths: { '/pets/{id}': { get: {} } },
  }));
  await writeFile(join(clientRoot, 'client.ts'), "fetch('/api/pets/42');");
  assert.deepEqual(await runContractCheck({ clientRoot, apiRoot, cachePaths }), {
    status: 'pass', checkedCalls: 1, findings: [], specDrift: [],
  });
});

test('Playwright dry run discovers a config and previews the filter without writes or execution', async (t) => {
  const { root, worktreeRoot, cachePaths } = await fixture(t);
  await writeFile(join(worktreeRoot, 'playwright.config.mjs'), 'export default {};');
  const report = await runUiVerify({
    worktreeRoot, cachePaths, dryRun: true, specFilter: 'checkout spec',
    executor: async () => assert.fail('Dry runs must not execute Playwright'),
  });
  assert.equal(report.status, 'dry-run');
  assert.equal(report.configPath, join(worktreeRoot, 'playwright.config.mjs'));
  assert.match(formatVerifyReportText(report), /checkout spec/);
  assert.deepEqual(await readdir(root), ['target']);
  const missing = await runUiVerify({ worktreeRoot, cachePaths, dryRun: true, configPath: 'missing.ts' });
  assert.equal(missing.status, 'error');
  assert.match(formatVerifyReportText(missing), /missing\.ts/);
});

test('Playwright uses a pack config outside a worktree with no local config', async (t) => {
  const { root, worktreeRoot, cachePaths } = await fixture(t);
  const config = join(root, 'pack-playwright.config.mjs');
  await writeFile(config, 'export default {};');
  const { verify: packConfig } = mergePolicyPacks([{
    packDir: root, source: 'file:external-pack',
    manifest: { version: 1, id: 'external', name: 'External pack', scope: 'team',
      verify: { config: 'pack-playwright.config.mjs', env: { TEST_ENV: 'from-pack' } } },
  }]);
  assert.ok(packConfig);
  const options = { worktreeRoot, cachePaths, packConfig };
  const report = await runUiVerify({
    ...options,
    executor: async (binary, args, cwd, env) => {
      assert.equal(binary, 'playwright');
      assert.equal(args[args.indexOf('--config') + 1], config);
      assert.equal(cwd, worktreeRoot);
      assert.equal(env.TEST_ENV, 'from-pack');
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(report.status, 'pass');
  assert.equal(report.configPath, config);
  assert.deepEqual(await readdir(worktreeRoot), []);
});

test('Playwright puts each run report and screenshots in cache and rejects a worktree alias', async (t) => {
  const { root, worktreeRoot, cachePaths } = await fixture(t);
  await writeFile(join(worktreeRoot, 'custom.js'), 'export default {};');
  const options = { worktreeRoot, cachePaths, trustStatus: 'trusted' as const, configPath: 'custom.js', specFilter: '--reporter=html' };
  const run = () => runUiVerify({
    ...options,
    executor: async (command, args, cwd, env) => {
      assert.equal(command, 'playwright');
      assert.equal(cwd, worktreeRoot);
      assert.deepEqual(args.slice(-2), ['--', '--reporter=html']);
      assert.ok(args.includes('--reporter=json'));
      assert.ok(args.includes('--update-snapshots=none'));
      const artifacts = args[args.indexOf('--output') + 1];
      const reportPath = env.PLAYWRIGHT_JSON_OUTPUT_FILE;
      assert.ok(artifacts && artifacts.startsWith(cachePaths.evidenceDir + sep));
      assert.ok(reportPath && reportPath.startsWith(cachePaths.evidenceDir + sep));
      assert.ok(env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE?.startsWith(cachePaths.evidenceDir + sep));
      assert.ok(env.PLAYWRIGHT_TRANSFORM_CACHE_DIR?.startsWith(cachePaths.evidenceDir + sep));
      await mkdir(artifacts);
      await writeFile(join(artifacts, 'screenshot.png'), 'image');
      await writeFile(reportPath, '{}');
      return { exitCode: 1, stdout: '', stderr: 'failed test' };
    },
  });
  const [first, second] = await Promise.all([run(), run()]);
  assert.equal(first.status, 'fail');
  assert.notEqual(first.reportPath, second.reportPath);
  assert.ok(first.artifactDir);
  assert.deepEqual(await readdir(first.artifactDir), ['screenshot.png']);
  assert.match(formatVerifyReportText(first), /failed test/);
  assert.deepEqual(await readdir(worktreeRoot), ['custom.js']);
  const alias = join(root, 'alias');
  await symlink(worktreeRoot, alias);
  const invalid = await runUiVerify({
    ...options, cachePaths: { ...cachePaths, evidenceDir: join(alias, 'evidence') },
    executor: async () => assert.fail('An invalid evidence path must not execute Playwright'),
  });
  assert.equal(invalid.status, 'error');
  assert.match(formatVerifyReportText(invalid), /outside the worktree/);
  assert.deepEqual(await readdir(worktreeRoot), ['custom.js']);
});
