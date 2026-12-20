import assert from 'node:assert/strict';

import { mkdir, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { runFlutterStaticChecks } from './flutter.js';

import { runTerraformStaticChecks } from './terraform.js';

import { formatContractReportText, runContractCheck } from './contract.js';

import { fixture, missingCli, staticOptions } from './specialized-runners.test.fixture.js';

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
