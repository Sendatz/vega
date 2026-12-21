import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-ext.test.fixture.js';

test('nightly-audit reports committed TypeScript errors in a clean checkout', async (t) => {
  const { cwd, home, git } = fixture(t);
  writeFileSync(join(cwd, 'index.ts'), 'export const answer: string = 42;');
  writeFileSync(join(cwd, 'tsconfig.json'), '{"compilerOptions":{"lib":["es5"],"types":[]}}');
  git('add', 'index.ts', 'tsconfig.json');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add TypeScript project');
  assert.equal(git('status', '--porcelain').toString(), '');
  const report = await invoke('nightly-audit', '--cwd', cwd, '--home', home, '--json');
  assert.equal(report.code, 1, report.stderr || report.stdout);
  assert.match(report.stdout, /"ruleId": "TS2322"/);
  assert.equal(git('status', '--porcelain').toString(), '');
});

test('pack validate requires a declared OpenAPI asset and accepts a bundle containing it', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const directory = join(root, 'pack');
  const spec = 'api/openapi.json';
  mkdirSync(join(directory, 'api'), { recursive: true });
  writeFileSync(join(directory, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'api-rules', name: 'API rules', scope: 'team', contract: { openApiSpec: spec },
  }));

  const missing = await invoke('pack', 'validate', directory, ...options);
  assert.equal(missing.code, 1, missing.stdout);
  for (const detail of ['api-rules', 'contract.openApiSpec', spec, directory]) {
    assert.ok(missing.stderr.includes(detail), missing.stderr);
  }

  writeFileSync(join(directory, spec), '{}');
  const archive = join(root, 'pack.tgz');
  const bundled = await invoke('pack', 'bundle', directory, '--out', archive, ...options);
  assert.equal(bundled.code, 0, bundled.stderr);
  const valid = await invoke('pack', 'validate', archive, ...options);
  assert.equal(valid.code, 0, valid.stderr);
});
