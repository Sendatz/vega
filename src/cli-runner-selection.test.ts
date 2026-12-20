import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-pure.test.fixture.js';

test('isolated unit tests require an isolated command before running or previewing a fallback', async (t) => {
  const { cwd, home } = fixture(t);
  const marker = join(cwd, 'test-ran');
  writeFileSync(join(cwd, 'index.ts'), 'export {};');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    scripts: { test: 'node -e "require(\'node:fs\').writeFileSync(\'test-ran\', \'\')"' },
  }));
  for (const flags of [[], ['--dry-run']]) {
    const result = await invoke('test', '--mode', 'unit', '--isolated', '--cwd', cwd, '--home', home, '--json', ...flags);
    assert.equal(existsSync(marker), false);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /isolated command/i);
    assert.equal(result.stdout, '');
  }
});

test('runner commands select repository tests, Playwright plans, and OpenAPI contracts', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'exit 19' } }));
  writeFileSync(join(cwd, 'playwright.config.js'), 'throw new Error("dry-run must not load config");');
  writeFileSync(join(cwd, 'openapi.json'), JSON.stringify({ openapi: '3.0.0', paths: { '/api/health': { get: {} } } }));
  writeFileSync(join(cwd, 'client.js'), 'fetch("/api/health");');
  const tests = await invoke('test', '--mode', 'unit', '--dry-run', ...options);
  assert.equal(tests.code, 0, tests.stderr);
  assert.match(tests.stdout, /npm test/);
  const unsupported = await invoke('test', '--mode', 'smoke', ...options);
  assert.equal(unsupported.code, 1);
  assert.match(unsupported.stderr, /Define tests\.smoke in a Policy Pack or \.svega\.json/);
  const playwright = await invoke('verify', '--dry-run', ...options);
  assert.equal(playwright.code, 0, playwright.stderr);
  assert.match(playwright.stdout, /"status": "dry-run"/);
  const contract = await invoke('contract', '--spec', 'openapi.json', ...options);
  assert.equal(contract.code, 0, contract.stderr);
  assert.match(contract.stdout, /"checkedCalls": 1/);
});

test('verify blocks an unapproved auto-detected Playwright config before creating evidence', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  for (const extension of ['js', 'cjs']) {
    const config = `playwright.config.${extension}`;
    writeFileSync(join(cwd, config), 'module.exports = {};');
    const result = await invoke('verify', ...options);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /Playwright.*svega trust approve/);
    assert.deepEqual(readdirSync(home), []);
    const preview = await invoke('verify', '--dry-run', ...options);
    assert.equal(preview.code, 0, preview.stdout);
    assert.ok(preview.stdout.includes(config));
    rmSync(join(cwd, config));
  }
});

test('scout candidates appear in the digest and schedules call a supported mode', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  writeFileSync(join(cwd, 'candidate.ts'), '// @ts-ignore\nexport {};\n');
  const scouted = await invoke('scout', '--lens', 'bugs', ...options);
  assert.equal(scouted.code, 0, scouted.stderr);
  assert.match(scouted.stdout, /candidate\.ts/);
  const digest = await invoke('digest', ...options);
  assert.equal(digest.code, 0, digest.stderr);
  assert.match(digest.stdout, /"nextCandidates": \[\s+\{/);
  const scheduled = await invoke('schedule', '--target', 'cron', '--mode', 'nightly-audit', ...options);
  assert.equal(scheduled.code, 0, scheduled.stderr);
  assert.match(scheduled.stdout, /svega check --full/);
  assert.equal((await invoke('nightly-audit', '--help')).code, 0);
});
