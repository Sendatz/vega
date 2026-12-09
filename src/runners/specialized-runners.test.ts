import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveCachePaths } from '../core/cache.js';
import { execGit } from '../core/git.js';
import { mergePolicyPacks } from '../core/policy-pack.js';
import type { StackId, StaticCheckOptions } from '../types.js';
import { runFlutterStaticChecks } from './flutter.js';
import { runTerraformStaticChecks } from './terraform.js';
import { formatContractReportText, runContractCheck } from './contract.js';
import { formatVerifyReportText, runUiVerify } from './verify.js';
import {
  formatFormalReportText,
  probeQuintTool,
  resolveExternalQuint,
  runFormalChecks,
  runFormalGateChecks,
} from './formal.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'svega-runner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktreeRoot = join(root, 'target');
  const cachePaths = resolveCachePaths('generic', 'test', { SVEGA_CACHE_DIR: join(root, 'cache') });
  await mkdir(worktreeRoot);
  return { root, worktreeRoot, cachePaths };
}

async function staticOptions(t: TestContext, stack: StackId): Promise<StaticCheckOptions> {
  const { worktreeRoot, cachePaths } = await fixture(t);
  return {
    profile: {
      stack, worktreeRoot, worktreeId: 'test', baseRef: 'HEAD', baseSha: 'sha',
      scope: { baseRef: 'HEAD', baseSha: 'sha', changedFiles: [], changedLines: new Map() },
      projectName: 'fixture', workspaceRoots: [], policyPreset: 'standard',
    },
    cachePaths,
    svegaRoot: worktreeRoot,
  };
}

async function missingCli(): Promise<never> {
  throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
}

test('Flutter converts machine analyzer diagnostics into worktree-relative findings', async (t) => {
  const options = await staticOptions(t, 'flutter');
  const root = options.profile.worktreeRoot;
  const outputs = await runFlutterStaticChecks(options, {
    executor: async (file: string, args: readonly string[], cwd: string) => {
      assert.equal(file, 'dart');
      assert.deepEqual(args, ['analyze', '--format=machine']);
      assert.equal(cwd, root);
      return {
        exitCode: 3,
        stdout: '',
        stderr: [
          `ERROR|COMPILE_TIME_ERROR|UNDEFINED_NAME|${join(root, 'lib/main.dart')}|8|2|5|Undefined name`,
          'INFO|LINT|AVOID_PRINT|lib/log.dart|2|9|5|Prefer logging',
        ].join('\n'),
      };
    },
  });
  assert.equal(outputs.length, 2);
  assert.equal(outputs[0]?.error, undefined);
  assert.deepEqual(outputs[0]?.findings, [
    { tool: 'flutter', ruleId: 'undefined_name', file: 'lib/main.dart', line: 8, column: 2, severity: 'error', message: 'Undefined name' },
    { tool: 'flutter', ruleId: 'avoid_print', file: 'lib/log.dart', line: 2, column: 9, severity: 'warn', message: 'Prefer logging' },
  ]);
});

test('Flutter falls back to flutter analyze and keeps the policy when both analyzers are missing', async (t) => {
  const options = await staticOptions(t, 'flutter');
  const found = await runFlutterStaticChecks(options, {
    executor: async (command, args) => {
      if (command === 'dart') return missingCli();
      assert.equal(command, 'flutter');
      assert.deepEqual(args, ['analyze', '--no-pub', '--machine']);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(found[0]?.command, 'flutter analyze --no-pub --machine');
  assert.equal(found[0]?.error, undefined);
  const unavailable = await runFlutterStaticChecks(options, { executor: missingCli });
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0]?.tool, 'policy');
});

test('Flutter checks Dart type tokens without a native analyzer', async (t) => {
  const options = await staticOptions(t, 'flutter');
  const { worktreeRoot } = options.profile;
  const file = join(worktreeRoot, 'lib.dart');
  await writeFile(file, [
    '/* nested /* dynamic ignored */ dynamic ignored */',
    "final label = r'dynamic ignored';",
    'final value = object.dynamic;',
    'void use(dynamic value, List<dynamic> values) {}',
  ].join('\n'));
  const [full] = await runFlutterStaticChecks(options, { executor: missingCli });
  assert.equal(full?.error, undefined);
  assert.equal(full?.mode, 'baseline-fingerprint');
  assert.deepEqual(full?.findings.map(({ ruleId, file, line, column }) => [ruleId, file, line, column]), [
    ['flutter/no-explicit-dynamic', 'lib.dart', 4, 10],
    ['flutter/no-explicit-dynamic', 'lib.dart', 4, 30],
  ]);
  const [scoped] = await runFlutterStaticChecks({ ...options, targetFiles: ['lib.dart'] }, { executor: missingCli });
  assert.equal(scoped?.mode, 'diff-lines');
  assert.deepEqual(scoped?.findings, full?.findings);
  const [off] = await runFlutterStaticChecks({
    ...options, profile: { ...options.profile, policyPreset: 'off' },
  }, { executor: missingCli });
  assert.deepEqual(off?.findings, []);
  await writeFile(file, [
    'void use(Object value, List<Object> values) {}',
    String.raw`final literal = r'dynamic ignored\';`,
  ].join('\n'));
  const [clean] = await runFlutterStaticChecks(options, { executor: missingCli });
  assert.deepEqual(clean?.findings, []);
});

test('Flutter distinguishes explicit dynamic types from identifiers with the same spelling', async (t) => {
  const options = await staticOptions(t, 'flutter');
  const { worktreeRoot } = options.profile;
  await writeFile(join(worktreeRoot, 'lib.dart'), [
    'void dynamic(String dynamic) {',
    '  print(dynamic);',
    '  dynamic.toString();',
    '}',
    'typedef Loose = dynamic;',
    'final items = <String, dynamic>{};',
    'bool match(Object value) => value is! dynamic;',
  ].join('\n'));
  const [output] = await runFlutterStaticChecks(options, { executor: missingCli });
  assert.deepEqual(output?.findings.map(({ line }) => line), [5, 6, 7]);
});

test('Terraform reports format and validation findings using only read-only subcommands', async (t) => {
  const options = await staticOptions(t, 'infra');
  const calls: string[][] = [];
  const outputs = await runTerraformStaticChecks(options, {
    executor: async (command: string, args: readonly string[], cwd: string) => {
      calls.push([command, ...args]);
      assert.equal(cwd, options.profile.worktreeRoot);
      if (args[0] === 'fmt') return { exitCode: 3, stdout: 'modules/main.tf\n', stderr: '' };
      return { exitCode: 1, stderr: '', stdout: JSON.stringify({
        format_version: '1.0', valid: false, diagnostics: [{
          severity: 'error', summary: 'Invalid value', detail: 'Expected a string',
          range: { filename: 'main.tf', start: { line: 8, column: 4 } },
        }, { severity: 'warning', summary: 'Deprecated attribute', detail: '' }],
      }) };
    },
  });
  assert.deepEqual(calls, [['terraform', 'fmt', '-check', '-recursive'], ['terraform', 'validate', '-json']]);
  assert.equal(outputs[0]?.mode, 'diff-files');
  assert.equal(outputs[0]?.findings[0]?.file, 'modules/main.tf');
  assert.equal(outputs[0]?.error, undefined);
  assert.equal(outputs[1]?.error, undefined);
  assert.deepEqual(outputs[1]?.findings, [
    { tool: 'terraform', ruleId: 'validate', file: 'main.tf', line: 8, column: 4, severity: 'error', message: 'Invalid value: Expected a string' },
    { tool: 'terraform', ruleId: 'validate', file: '.', line: 1, severity: 'warn', message: 'Deprecated attribute' },
  ]);
});

test('Terraform keeps the policy without the CLI and retains non-JSON failure output', async (t) => {
  const options = await staticOptions(t, 'infra');
  const missing = await runTerraformStaticChecks(options, {
    executor: missingCli,
  });
  assert.equal(missing.length, 1);
  assert.equal(missing[0]?.tool, 'policy');
  const errored = await runTerraformStaticChecks(options, {
    executor: async (_command, args) => args[0] === 'fmt'
      ? { exitCode: 0, stdout: '', stderr: '' }
      : { exitCode: 1, stdout: 'Terraform could not open this module.', stderr: '' },
  });
  assert.equal(errored[1]?.error, 'Terraform could not open this module.');
});

test('Terraform finds literal AWS access keys without the CLI', async (t) => {
  const options = await staticOptions(t, 'infra');
  const { worktreeRoot } = options.profile;
  const key = 'AKIA' + '0'.repeat(16);
  const file = join(worktreeRoot, 'main.tf');
  await writeFile(file, [
    '# ignored = "' + key + '"',
    'access_key = "' + key + '"',
    'reference = var.access_key',
  ].join('\n'));
  const [blocked] = await runTerraformStaticChecks(options, { executor: missingCli });
  assert.equal(blocked?.error, undefined);
  assert.deepEqual(blocked?.findings.map(({ ruleId, file, line }) => [ruleId, file, line]), [
    ['infra/no-hardcoded-aws-key', 'main.tf', 2],
  ]);
  assert.ok(blocked?.findings.every(({ message }) => !message.includes(key)));
  await writeFile(file, 'access_key = var.access_key');
  const [clean] = await runTerraformStaticChecks(options, { executor: missingCli });
  assert.deepEqual(clean?.findings, []);
});

test('Terraform detects literal passwords and accepts interpolated and variable values', async (t) => {
  const options = await staticOptions(t, 'infra');
  const { worktreeRoot } = options.profile;
  await writeFile(join(worktreeRoot, 'main.tf'), [
    '# password = "ignored"',
    'password = "literal"',
    'password = "prefix-${var.password}"',
    'password = "$${escaped-template}"',
    'password = var.password',
    'password = "first" == var.mode ? var.one : var.two',
    'value = { "password" = "literal" }',
  ].join('\n'));
  const [output] = await runTerraformStaticChecks(options, { executor: missingCli });
  assert.deepEqual(output?.findings.map(({ ruleId, line }) => [ruleId, line]), [
    ['infra/no-hardcoded-password', 2],
    ['infra/no-hardcoded-password', 4],
    ['infra/no-hardcoded-password', 7],
  ]);
});

test('Terraform requires fully enabled S3 public access blocks in the same module', async (t) => {
  const base = await staticOptions(t, 'infra');
  const options = { ...base, targetFiles: ['access.tf'] };
  const { worktreeRoot } = options.profile;
  await writeFile(join(worktreeRoot, 'buckets.tf'), [
    'resource "aws_s3_bucket" "covered" {}',
    'resource "aws_s3_bucket" "partial" {}',
    'resource "aws_s3_bucket" "uncovered" {}',
  ].join('\n'));
  const accessBlock = (name: string, complete = true) => [
    'resource "aws_s3_bucket_public_access_block" "policy_' + name + '" {',
    '  bucket = aws_s3_bucket.' + name + '.id',
    '  block_public_acls = true',
    '  block_public_policy = true',
    '  ignore_public_acls = true',
    '  restrict_public_buckets = ' + complete,
    '}',
  ].join('\n');
  await writeFile(join(worktreeRoot, 'access.tf'), [accessBlock('covered'), accessBlock('partial', false)].join('\n'));
  await mkdir(join(worktreeRoot, 'nested'));
  await writeFile(join(worktreeRoot, 'nested', 'access.tf'), accessBlock('uncovered'));
  const [output] = await runTerraformStaticChecks(options, { executor: missingCli });
  assert.equal(output?.mode, 'baseline-fingerprint');
  assert.deepEqual(output?.findings.map(({ ruleId, file, line }) => [ruleId, file, line]), [
    ['infra/s3-public-access-block', 'buckets.tf', 2],
    ['infra/s3-public-access-block', 'buckets.tf', 3],
  ]);
  await writeFile(join(worktreeRoot, 'access.tf'), ['covered', 'partial', 'uncovered'].map((name) => accessBlock(name)).join('\n'));
  const [clean] = await runTerraformStaticChecks(options, { executor: missingCli });
  assert.deepEqual(clean?.findings, []);
});

test('OpenAPI checks client methods against concrete and parameterized paths', async (t) => {
  const { worktreeRoot: clientRoot, cachePaths } = await fixture(t);
  const openApiSpecPath = join(clientRoot, 'api.json');
  await writeFile(openApiSpecPath, JSON.stringify({
    openapi: '3.1.1', servers: [{ url: '/api/v1' }], paths: {
      '/pets/{id}': { get: {}, delete: {} },
      '/pets/mine': { get: {} },
      '/pets': { post: {} },
    },
  }));
  await writeFile(join(clientRoot, 'client.ts'), [
    'fetch(`/api/v1/pets/${id}?include=owner`);',
    "axios.request({ url: 'https://example.test/api/v1/pets', method: 'POST' });",
    "axios.delete('/api/v1/pets/mine');",
    "fetch('/api/v1/missing', { method: 'PATCH' });",
    "// axios.get('/ignored/comment');",
    `const example = "fetch('/ignored/string')";`,
  ].join('\n'));
  const report = await runContractCheck({ clientRoot, openApiSpecPath, cachePaths });
  assert.equal(report.status, 'fail');
  assert.equal(report.checkedCalls, 4);
  assert.deepEqual(report.findings.map(({ kind, method, line }) => ({ kind, method, line })), [
    { kind: 'method-not-found', method: 'DELETE', line: 3 },
    { kind: 'path-not-found', method: 'PATCH', line: 4 },
  ]);
  assert.match(formatContractReportText(report), /client\.ts:4.*PATCH.*\/api\/v1\/missing/);
});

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

test('Contract merges trusted extractor output with live routes and rejects invalid JSON', async (t) => {
  const { root, worktreeRoot: clientRoot, cachePaths } = await fixture(t);
  const apiRoot = join(root, 'api');
  await mkdir(apiRoot);
  await writeFile(join(apiRoot, 'server.js'), "app.get('/native', handler);");
  await writeFile(join(clientRoot, 'client.ts'), "fetch('/native'); axios.post('/extracted/42');");
  const extractor = join(apiRoot, 'routes.mjs');
  const command = [process.execPath, 'routes.mjs'].map((part) => JSON.stringify(part)).join(' ');
  await writeFile(extractor, 'process.stdout.write(JSON.stringify([{ method: "POST", path: "/extracted/:id" }]));');
  const options = { clientRoot, apiRoot, cachePaths, contract: { routeExtractor: command } };
  const trusted = { ...options, trustStatus: 'trusted' as const };
  assert.deepEqual(await runContractCheck(trusted), { status: 'pass', checkedCalls: 2, findings: [] });
  assert.match(formatContractReportText(await runContractCheck(options)), /trust/i);
  await writeFile(extractor, 'process.stdout.write("{}");');
  assert.match(formatContractReportText(await runContractCheck(trusted)), /expected.*route.*array/i);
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
  const report = await runUiVerify(trusted);
  assert.equal(report.status, 'pass');
  assert.match(formatVerifyReportText(report), /^Verify pass\n/);
  const dryCustom = await runUiVerify({ ...trusted, dryRun: true });
  assert.match(formatVerifyReportText(dryCustom), /^Verify dry-run\n/);
  assert.ok(report.reportPath.startsWith(cachePaths.evidenceDir + '/'));
  assert.deepEqual(JSON.parse(await readFile(report.reportPath, 'utf8')), ['from-pack', 'one spec']);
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
      assert.ok(artifacts && artifacts.startsWith(cachePaths.evidenceDir + '/'));
      assert.ok(reportPath && reportPath.startsWith(cachePaths.evidenceDir + '/'));
      assert.ok(env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE?.startsWith(cachePaths.evidenceDir + '/'));
      assert.ok(env.PLAYWRIGHT_TRANSFORM_CACHE_DIR?.startsWith(cachePaths.evidenceDir + '/'));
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

test('Quint discovers nested models, applies optional manifest settings and supports selecting a spec', async (t) => {
  const { worktreeRoot } = await fixture(t);
  const formalDir = join(worktreeRoot, 'models');
  const nestedDir = join(formalDir, 'nested');
  await mkdir(nestedDir, { recursive: true });
  await writeFile(join(formalDir, 'queue.qnt'), '');
  await writeFile(join(formalDir, 'queue.broken.qnt'), '');
  await writeFile(join(nestedDir, 'ledger.qnt'), '');
  await writeFile(join(formalDir, 'manifest.json'), JSON.stringify({
    specs: [{ id: 'queue-proof', file: 'queue.qnt', main: 'Queue', invariant: 'safe' }],
  }));
  const calls: string[][] = [];
  const options = {
    worktreeRoot, formalDirs: ['models', nestedDir], quintBin: 'quint',
    executor: async (command: string, args: readonly string[]) => {
      calls.push([command, ...args]);
      return { exitCode: 0, stdout: '[ok] No violation found', stderr: '' };
    },
  };
  const one = await runFormalChecks({ ...options, specId: 'queue-proof' });
  assert.equal(one.status, 'pass');
  assert.deepEqual(calls, [['quint', 'verify', join(formalDir, 'queue.qnt'), '--main', 'Queue', '--invariant', 'safe']]);
  assert.match(formatFormalReportText(one), /queue-proof/);
  const all = await runFormalChecks({ ...options, all: true });
  assert.deepEqual(all.results.map(({ id }) => id).sort(), ['ledger', 'queue-proof']);
  assert.equal((await runFormalChecks({ ...options, specId: 'unknown' })).status, 'error');
});

test('Quint normalizes array manifests and forwards verification settings', async (t) => {
  const { worktreeRoot } = await fixture(t);
  await writeFile(join(worktreeRoot, 'model.qnt'), '');
  const manifestPath = join(worktreeRoot, 'manifest.json');
  const spec = { id: 'proof', file: 'model.qnt', invariant: 'safe', bounds: '12', args: ['--verbosity=1'] };
  await writeFile(manifestPath, JSON.stringify([spec]));
  const report = await runFormalChecks({
    worktreeRoot, formalDirs: ['.'],
    executor: async (_command, args) => {
      assert.deepEqual(args, [
        'verify', join(worktreeRoot, 'model.qnt'), '--invariant', 'safe', '--max-steps', '12', '--verbosity=1',
      ]);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(report.status, 'pass');
  await writeFile(manifestPath, JSON.stringify([{ ...spec, args: ['--out', 'output.json'] }]));
  assert.equal((await runFormalChecks({
    worktreeRoot, formalDirs: ['.'], executor: async () => assert.fail('Unsafe args must be rejected before execution'),
  })).status, 'error');
});

test('Quint reports drift from committed, staged, unstaged and untracked covered files', async (t) => {
  const { worktreeRoot } = await fixture(t);
  const git = (...args: string[]) => execGit(worktreeRoot, args);
  const write = (file: string, text = '') => writeFile(join(worktreeRoot, file), text);
  const manifest = (sha: string) => write('manifest.json', JSON.stringify([{
    id: 'model', file: 'model.qnt', invariant: 'safe', syncedCommitSha: sha,
    coveredFiles: ['committed.ts', 'staged.ts', 'unstaged.ts', 'untracked.ts'],
  }]));
  await git('init', '--quiet');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.test');
  for (const file of ['model.qnt', 'committed.ts', 'staged.ts', 'unstaged.ts']) await write(file);
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'Baseline');
  const base = (await git('rev-parse', 'HEAD')).trim();
  await manifest(base);
  const options = {
    worktreeRoot, formalDirs: ['.'],
    executor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  };
  assert.equal((await runFormalChecks(options)).status, 'pass');
  await write('committed.ts', 'committed');
  await git('commit', '--quiet', '-am', 'Change covered code');
  await write('staged.ts', 'staged');
  await git('add', 'staged.ts');
  await write('staged.ts');
  await write('unstaged.ts', 'unstaged');
  await write('untracked.ts', 'untracked');
  const drift = await runFormalChecks(options);
  assert.deepEqual(drift.results[0]?.driftedFiles, ['committed.ts', 'staged.ts', 'unstaged.ts', 'untracked.ts']);
  assert.match(formatFormalReportText(drift), /unstaged\.ts/);
  assert.equal(drift.results[0]?.status, 'drift');
  assert.equal(drift.status, 'drift');
  const failure = await runFormalChecks({
    ...options, executor: async () => ({ exitCode: 1, stdout: '[violation] Counterexample', stderr: '' }),
  });
  assert.equal(failure.status, 'fail');
  await manifest('0'.repeat(base.length));
  const unknown = await runFormalChecks(options);
  assert.equal(unknown.status, 'drift');
  assert.match(formatFormalReportText(unknown), /could not verify/i);
});

test('Quint mutant checks require a counterexample and report surviving mutants', async (t) => {
  const { worktreeRoot } = await fixture(t);
  const directory = join(worktreeRoot, 'models');
  await mkdir(directory);
  await writeFile(join(directory, 'model.qnt'), '');
  await writeFile(join(directory, 'model.broken.qnt'), '');
  await writeFile(join(directory, 'manifest.json'), JSON.stringify([{
    id: 'model', file: 'model.qnt', invariant: 'safe',
  }]));
  const violation = { exitCode: 1, stdout: '\u001b[31m[violation]\u001b[0m Found an issue', stderr: '' };
  const pass = { exitCode: 0, stdout: '[ok] No violation found', stderr: '' };
  const options = { worktreeRoot, formalDirs: ['models'], verifyMutants: true };
  const result = await runFormalChecks({
    ...options, executor: async (_command, args) => args[1]?.endsWith('.broken.qnt') ? violation : pass,
  });
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.results.map(({ mutant, status }) => [mutant, status]), [[false, 'pass'], [true, 'pass']]);
  assert.match(formatFormalReportText(result), /mutant.*counterexample/i);
  const survived = await runFormalChecks({ ...options, executor: async () => pass });
  assert.equal(survived.status, 'fail');
  assert.equal(survived.results[1]?.status, 'fail');
  const brokenBackend = await runFormalChecks({
    ...options, executor: async (_command, args) => args[1]?.endsWith('.broken.qnt')
      ? { exitCode: 1, stdout: '', stderr: 'Java missing' } : pass,
  });
  assert.equal(brokenBackend.status, 'inconclusive');
  const invalidModel = await runFormalChecks({ ...options, verifyMutants: false, executor: async () => violation });
  assert.equal(invalidModel.status, 'fail');
});

test('Quint prefers the worktree binary, then the nearest formal binary, then PATH', async (t) => {
  const { root, worktreeRoot } = await fixture(t);
  const formalDir = join(root, 'pack', 'models');
  const worktreeBin = join(worktreeRoot, 'node_modules', '.bin');
  const formalBin = join(root, 'pack', 'node_modules', '.bin');
  const externalBin = join(root, 'external-bin');
  await Promise.all([formalDir, worktreeBin, formalBin, externalBin].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(join(formalDir, 'model.qnt'), '');
  await writeFile(join(formalDir, 'manifest.json'), JSON.stringify([{ id: 'model', file: 'model.qnt', invariant: 'safe' }]));
  const local = join(worktreeBin, 'quint');
  const packed = join(formalBin, 'quint');
  const external = join(externalBin, 'quint');
  await writeFile(local, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(packed, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(external, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const resolved = await resolveExternalQuint({
    worktreeRoot,
    packDirs: [join(root, 'pack')],
    env: { PATH: `${worktreeBin}:${formalBin}:${externalBin}` },
  });
  assert.equal(resolved.binary, external);
  assert.ok(resolved.skippedLocal.includes(local));
  assert.ok(resolved.skippedLocal.includes(packed));

  const withoutExternal = await resolveExternalQuint({
    worktreeRoot,
    packDirs: [join(root, 'pack')],
    env: { PATH: `${worktreeBin}:${formalBin}` },
  });
  assert.equal(withoutExternal.binary, undefined);
  assert.ok(withoutExternal.skippedLocal.includes(local));
});

test('Quint reports a missing CLI as inconclusive', async (t) => {
  const { worktreeRoot } = await fixture(t);
  await writeFile(join(worktreeRoot, 'model.qnt'), '');
  await writeFile(join(worktreeRoot, 'manifest.json'), JSON.stringify([{ id: 'model', file: 'model.qnt', invariant: 'safe' }]));
  const report = await runFormalChecks({
    worktreeRoot, formalDirs: ['.'],
    executor: missingCli,
  });
  assert.equal(report.status, 'inconclusive');
  assert.match(formatFormalReportText(report), /quint.*not found/i);
});

test('runFormalGateChecks enforces advisory vs required truth table, skips unrelated changes, and isolates drift from missing Quint', async (t) => {
  const { root, worktreeRoot } = await fixture(t);
  const git = (...args: string[]) => execGit(worktreeRoot, args);
  await git('init', '--quiet');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.test');
  await mkdir(join(worktreeRoot, 'src', 'pay'), { recursive: true });
  await mkdir(join(worktreeRoot, 'src', 'ui'), { recursive: true });
  await mkdir(join(worktreeRoot, 'formal'), { recursive: true });
  await writeFile(join(worktreeRoot, 'src', 'pay', 'retry.ts'), 'export const retry = 1;\n');
  await writeFile(join(worktreeRoot, 'src', 'ui', 'button.ts'), 'export const label = "ok";\n');
  await writeFile(join(worktreeRoot, 'formal', 'retry.qnt'), 'module Retry {}\n');
  await writeFile(join(worktreeRoot, 'formal', 'retry.broken.qnt'), 'module Retry {}\n');
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'Base');
  const baseSha = (await git('rev-parse', 'HEAD')).trim();

  const writeManifest = async (extra: Record<string, unknown> = {}) => {
    await writeFile(join(worktreeRoot, 'formal', 'manifest.json'), JSON.stringify({
      specs: [{
        id: 'retry-once',
        file: 'retry.qnt',
        main: 'Retry',
        invariant: 'atMostOnce',
        witnessTest: 'retryAfterDeliveryTest',
        bounds: '4',
        coveredFiles: ['src/pay/retry.ts'],
        syncedCommitSha: baseSha,
        ...extra,
      }],
    }));
  };
  await writeManifest();

  const externalBin = join(root, 'ext-bin');
  await mkdir(externalBin, { recursive: true });
  const fakeQuint = join(externalBin, 'quint');
  await writeFile(fakeQuint, '#!/bin/sh\necho "0.35.0"\n', { mode: 0o755 });
  const envWithQuint = { PATH: externalBin };
  const envNoQuint = { PATH: '' };
  const requiredSelector = [{
    source: 'repository' as const,
    id: 'retry-once',
    origin: { packId: 'proj', scope: 'project' as const, source: 'proj' },
  }];

  const probe = await probeQuintTool({
    worktreeRoot,
    env: envWithQuint,
    typedExecutor: async () => ({ kind: 'exit', exitCode: 0, stdout: '0.35.0\n', stderr: '' }),
  });
  assert.equal(probe.available, true);
  assert.equal(probe.version, '0.35.0');
  assert.equal(probe.path, fakeQuint);

  let unrelatedCalls = 0;
  const unrelated = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/ui/button.ts'],
    env: envWithQuint,
    typedExecutor: async () => {
      unrelatedCalls += 1;
      return { kind: 'exit', exitCode: 0, stdout: '[ok] No violation found', stderr: '' };
    },
  });
  assert.equal(unrelated.status, 'pass');
  assert.equal(unrelated.outcomes.length, 0);
  assert.equal(unrelated.invocations, 0);
  assert.equal(unrelatedCalls, 0);

  const allPassExecutor = async (_cmd: string, args: readonly string[]) => {
    if (args[0] === 'test') {
      return { kind: 'exit' as const, exitCode: 0, stdout: '  ok retryAfterDeliveryTest\n1 passing', stderr: '' };
    }
    if (args[1]?.endsWith('.broken.qnt')) {
      return { kind: 'exit' as const, exitCode: 1, stdout: '[violation] Found an issue', stderr: '' };
    }
    return { kind: 'exit' as const, exitCode: 0, stdout: '[ok] No violation found', stderr: '' };
  };

  const fullPass = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    requiredModelChecks: requiredSelector,
    env: envWithQuint,
    typedExecutor: allPassExecutor,
  });
  assert.equal(fullPass.status, 'pass');
  assert.equal(fullPass.invocations, 3);
  assert.equal(fullPass.outcomes[0]?.solverStatus, 'pass');
  assert.equal(fullPass.outcomes[0]?.mutantStatus, 'pass');
  assert.equal(fullPass.outcomes[0]?.witnessStatus, 'pass');
  assert.equal(fullPass.outcomes[0]?.driftStatus, 'current');
  assert.equal(fullPass.outcomes[0]?.blocking, false);

  const violationAdv = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    env: envWithQuint,
    typedExecutor: async () => ({ kind: 'exit', exitCode: 1, stdout: '[violation] Counterexample trace', stderr: '' }),
  });
  assert.equal(violationAdv.status, 'fail');
  assert.equal(violationAdv.outcomes[0]?.blocking, true);
  assert.equal(violationAdv.outcomes[0]?.solverStatus, 'fail');
  assert.ok(violationAdv.outcomes[0]?.traceDigest);

  const survivingMutant = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    env: envWithQuint,
    typedExecutor: async (_cmd, args) => args[0] === 'test'
      ? { kind: 'exit', exitCode: 0, stdout: '1 passing', stderr: '' }
      : { kind: 'exit', exitCode: 0, stdout: '[ok] No violation found', stderr: '' },
  });
  assert.equal(survivingMutant.status, 'fail');
  assert.equal(survivingMutant.outcomes[0]?.blocking, true);
  assert.equal(survivingMutant.outcomes[0]?.mutantStatus, 'fail');

  const failingWitness = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    env: envWithQuint,
    typedExecutor: async (_cmd, args) => {
      if (args[0] === 'test') return { kind: 'exit', exitCode: 1, stdout: '1 failing', stderr: '' };
      if (args[1]?.endsWith('.broken.qnt')) return { kind: 'exit', exitCode: 1, stdout: '[violation] Found', stderr: '' };
      return { kind: 'exit', exitCode: 0, stdout: '[ok] No violation found', stderr: '' };
    },
  });
  assert.equal(failingWitness.status, 'fail');
  assert.equal(failingWitness.outcomes[0]?.blocking, true);
  assert.equal(failingWitness.outcomes[0]?.witnessStatus, 'fail');

  await writeFile(join(worktreeRoot, 'src', 'pay', 'retry.ts'), 'export const retry = 2;\n');

  const driftAndMissingAdv = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    env: envNoQuint,
  });
  assert.equal(driftAndMissingAdv.status, 'pass');
  assert.equal(driftAndMissingAdv.outcomes[0]?.blocking, false);
  assert.equal(driftAndMissingAdv.outcomes[0]?.solverStatus, 'inconclusive');
  assert.equal(driftAndMissingAdv.outcomes[0]?.driftStatus, 'drift');
  assert.deepEqual(driftAndMissingAdv.outcomes[0]?.driftedFiles, ['src/pay/retry.ts']);
  assert.match(driftAndMissingAdv.warnings[0] ?? '', /changed since/i);
  assert.match(driftAndMissingAdv.warnings[0] ?? '', /Quint did not run/i);

  const driftReq = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    requiredModelChecks: requiredSelector,
    env: envWithQuint,
    typedExecutor: allPassExecutor,
  });
  assert.equal(driftReq.status, 'fail');
  assert.equal(driftReq.outcomes[0]?.blocking, true);
  assert.equal(driftReq.outcomes[0]?.solverStatus, 'pass');
  assert.equal(driftReq.outcomes[0]?.driftStatus, 'drift');

  const missingQuintReq = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    requiredModelChecks: requiredSelector,
    env: envNoQuint,
  });
  assert.equal(missingQuintReq.status, 'error');
  assert.equal(missingQuintReq.outcomes[0]?.blocking, true);
  assert.equal(missingQuintReq.outcomes[0]?.solverStatus, 'inconclusive');

  const missingSelector = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/ui/button.ts'],
    requiredModelChecks: [{
      source: 'repository',
      id: 'does-not-exist',
      origin: { packId: 'proj', scope: 'project', source: 'proj' },
    }],
    env: envWithQuint,
  });
  assert.equal(missingSelector.status, 'error');
  assert.equal(missingSelector.outcomes[0]?.blocking, true);
  assert.equal(missingSelector.outcomes[0]?.solverStatus, 'error');
  assert.match(missingSelector.outcomes[0]?.detail ?? '', /was not found/i);
});

test('Quint verify timeouts include an Apalache warm-up hint while witness test timeouts stay clean', async (t) => {
  const { root, worktreeRoot } = await fixture(t);
  const git = (...args: string[]) => execGit(worktreeRoot, args);
  await git('init', '--quiet');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.test');
  await mkdir(join(worktreeRoot, 'src'), { recursive: true });
  await mkdir(join(worktreeRoot, 'formal'), { recursive: true });
  await writeFile(join(worktreeRoot, 'src', 'queue.ts'), 'export const size = 1;\n');
  await writeFile(join(worktreeRoot, 'formal', 'queue.qnt'), 'module Queue {}\n');
  await writeFile(join(worktreeRoot, 'formal', 'queue.broken.qnt'), 'module Queue {}\n');
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'Base');
  const baseSha = (await git('rev-parse', 'HEAD')).trim();
  await writeFile(join(worktreeRoot, 'formal', 'manifest.json'), JSON.stringify({
    specs: [{
      id: 'queue-safe',
      file: 'queue.qnt',
      main: 'Queue',
      invariant: 'bounded',
      witnessTest: 'enqueueWitness',
      bounds: '4',
      coveredFiles: ['src/queue.ts'],
      syncedCommitSha: baseSha,
    }],
  }));

  const externalBin = join(root, 'ext-bin');
  await mkdir(externalBin, { recursive: true });
  await writeFile(join(externalBin, 'quint'), '#!/bin/sh\necho "0.35.0"\n', { mode: 0o755 });
  const envWithQuint = { PATH: externalBin };
  const timeoutOutcome = { kind: 'timeout' as const, stdout: '', stderr: '', timeoutMs: 30_000 };

  const manualPositiveTimeout = await runFormalChecks({
    worktreeRoot,
    formalDirs: ['formal'],
    env: envWithQuint,
    typedExecutor: async () => timeoutOutcome,
  });
  assert.equal(manualPositiveTimeout.status, 'inconclusive');
  assert.match(manualPositiveTimeout.results[0]?.detail ?? '', /Quint verify timed out after 30000 ms/i);
  assert.match(manualPositiveTimeout.results[0]?.detail ?? '', /Apalache/i);
  assert.match(manualPositiveTimeout.results[0]?.detail ?? '', /quint verify/i);
  assert.match(formatFormalReportText(manualPositiveTimeout), /Apalache/i);

  const manualMutantTimeout = await runFormalChecks({
    worktreeRoot,
    formalDirs: ['formal'],
    verifyMutants: true,
    env: envWithQuint,
    typedExecutor: async (_cmd, args) => args[1]?.endsWith('.broken.qnt')
      ? timeoutOutcome
      : { kind: 'exit', exitCode: 0, stdout: '[ok] No violation found', stderr: '' },
  });
  assert.equal(manualMutantTimeout.status, 'inconclusive');
  assert.match(manualMutantTimeout.results[1]?.detail ?? '', /Mutant verify timed out after 30000 ms/i);
  assert.match(manualMutantTimeout.results[1]?.detail ?? '', /Apalache/i);
  assert.match(manualMutantTimeout.results[1]?.detail ?? '', /quint verify/i);

  const gateVerifyTimeout = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/queue.ts'],
    env: envWithQuint,
    typedExecutor: async () => timeoutOutcome,
  });
  assert.equal(gateVerifyTimeout.status, 'pass');
  assert.equal(gateVerifyTimeout.outcomes[0]?.solverStatus, 'inconclusive');
  assert.match(gateVerifyTimeout.outcomes[0]?.detail ?? '', /Apalache/i);
  assert.match(gateVerifyTimeout.outcomes[0]?.detail ?? '', /quint verify/i);
  assert.match(gateVerifyTimeout.warnings[0] ?? '', /Apalache/i);
  assert.match(gateVerifyTimeout.warnings[0] ?? '', /quint verify/i);

  const gateWitnessTimeout = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/queue.ts'],
    env: envWithQuint,
    typedExecutor: async (_cmd, args) => {
      if (args[0] === 'test') return timeoutOutcome;
      if (args[1]?.endsWith('.broken.qnt')) {
        return { kind: 'exit', exitCode: 1, stdout: '[violation] Found', stderr: '' };
      }
      return { kind: 'exit', exitCode: 0, stdout: '[ok] No violation found', stderr: '' };
    },
  });
  assert.equal(gateWitnessTimeout.status, 'pass');
  assert.equal(gateWitnessTimeout.outcomes[0]?.solverStatus, 'pass');
  assert.equal(gateWitnessTimeout.outcomes[0]?.mutantStatus, 'pass');
  assert.equal(gateWitnessTimeout.outcomes[0]?.witnessStatus, 'inconclusive');
  assert.match(gateWitnessTimeout.outcomes[0]?.detail ?? '', /Witness test enqueueWitness timed out after 30000 ms/i);
  assert.doesNotMatch(gateWitnessTimeout.outcomes[0]?.detail ?? '', /apalache|download/i);
  assert.doesNotMatch(gateWitnessTimeout.warnings[0] ?? '', /apalache|download/i);
});
