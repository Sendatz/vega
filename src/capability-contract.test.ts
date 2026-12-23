import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fixture, quote } from './capability-contract.test.fixture.js';

test('a custom test mode checks its env file before spawn and supports isolation and scrubbing', async (t) => {
  const { root, repo, cache, git, run } = fixture(t);
  const marker = join(root, 'spawned');
  const probe = join(repo, 'probe.cjs');
  const file = join(repo, 'test file.txt');
  writeFileSync(probe, `
    require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');
    process.stdout.write(JSON.stringify([process.argv[2], process.argv[3], process.env.FIXTURE_TOKEN ?? 'scrubbed']));
  `);
  const command = `"${process.execPath}" "\${packDir}/probe.cjs"`;
  writeFileSync(join(repo, '.svega.json'), JSON.stringify({ tests: { 'migration-check': {
    command: `${command} default`, isolatedCommand: `${command} isolated`,
    scrubEnv: ['FIXTURE_TOKEN'], requireEnvFile: { path: '.env.test', equals: { MODE: 'test' } },
    readOnlyWorktree: true,
  } } }));
  writeFileSync(file, '');
  const envFile = join(repo, '.env.test');
  writeFileSync(envFile, 'MODE=production\n');
  const args = ['test', '--mode', 'migration-check', '--file', file];
  const env = { FIXTURE_TOKEN: 'secret-value' };

  await run(['trust', 'approve']);
  assert.match(await run([...args, '--isolated', '--json'], 1, { env }), /does not match the required value/);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(cache), false);

  writeFileSync(envFile, 'MODE=test\n');
  git('add', '.');
  git('commit', '-qm', 'Configure test mode');
  const preview = await run([...args, '--isolated', '--dry-run'], 0, { env });
  assert.ok(preview.includes(`.cjs" isolated ${quote(file)}`));
  assert.match(preview, /Scrub.*FIXTURE_TOKEN/i);
  assert.doesNotMatch(preview, /secret-value/);
  assert.equal(existsSync(marker), false);
  assert.ok((await run(args, 0, { env })).includes(JSON.stringify(['default', file, 'scrubbed'])));
  assert.ok((await run([...args, '--isolated'], 0, { env })).includes(JSON.stringify(['isolated', file, 'scrubbed'])));
  assert.equal(existsSync(marker), true);
  assert.deepEqual(readdirSync(cache), []);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});
