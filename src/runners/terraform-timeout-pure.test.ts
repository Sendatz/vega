import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { StaticCheckOptions } from '../types.js';
import { createTerraformExecutor, DEFAULT_TERRAFORM_TIMEOUT_MS, runTerraformStaticChecks } from './terraform.js';

type ExecFileImpl = NonNullable<NonNullable<Parameters<typeof createTerraformExecutor>[0]>['execFileImpl']>;
type Call = Parameters<ExecFileImpl>;

function recording(calls: Call[]): ExecFileImpl {
  return async (...call) => {
    calls.push(call);
    return { stdout: '', stderr: '' };
  };
}

test('Terraform forwards the default and custom timeouts with a scrubbed environment', async () => {
  const calls: Call[] = [];
  const executor = createTerraformExecutor({
    execFileImpl: recording(calls),
    env: {
      PATH: '', KEPT: 'yes', TF_CLI_ARGS: 'a', TF_CLI_ARGS_fmt: 'b', TF_CLI_ARGS_validate: 'c', TF_LOG_PATH: 'd',
      SVEGA_SIGNING_KEY: 'e', SVEGA_VERIFIER_SIGNING_KEY: 'f', SVEGA_ROOT_SIGNING_KEY: 'g',
    },
  });
  await executor('terraform', ['fmt'], '.');
  await executor('terraform', ['fmt'], '.', 25);
  assert.equal(DEFAULT_TERRAFORM_TIMEOUT_MS, 120_000);
  assert.deepEqual(calls.map(([, , options]) => [options.timeout, options.killSignal]), [[120_000, 'SIGKILL'], [25, 'SIGKILL']]);
  assert.deepEqual(calls[0]?.[2].env, { PATH: '', KEPT: 'yes' });
});

test('Terraform reports timed-out commands as a clean check error', async () => {
  const executor = createTerraformExecutor({
    env: { PATH: '' },
    execFileImpl: async () => {
      throw Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', code: 1, stdout: '', stderr: '' });
    },
  });
  const options = { profile: { worktreeRoot: '.', policyPreset: 'off' } } as StaticCheckOptions;
  const outputs = await runTerraformStaticChecks(options, { executor, timeoutMs: 25 });
  assert.deepEqual(outputs.slice(0, 2).map(({ error }) => error), Array(2).fill('terraform timed out after 25ms'));
});

test('Terraform launches a Windows batch shim through ComSpec with verbatim arguments', async (t) => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'svega-terraform-shim-')));
  const { platform } = process;
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  const shim = join(bin, 'terraform.CMD');
  writeFileSync(shim, '@echo off\r\n');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const calls: Call[] = [];
  const interpreter = join(bin, 'cmd.exe');
  const env = { PATH: bin, PATHEXT: '.CMD', ComSpec: interpreter };
  await createTerraformExecutor({ execFileImpl: recording(calls), env })('terraform', ['validate', '-json'], bin);
  const [file, args, options] = calls[0] ?? [];
  assert.equal(file, interpreter);
  assert.deepEqual(args, ['/d', '/s', '/v:off', '/c', `""${shim}" "validate" "-json""`]);
  assert.equal(options?.windowsVerbatimArguments, true);
});
