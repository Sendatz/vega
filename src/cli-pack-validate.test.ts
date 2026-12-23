import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-pure.test.fixture.js';

test('pack validate checks pack-relative verify configs and defers external absolute paths', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const directory = join(root, 'pack');
  const config = 'playwright.config.mjs';
  mkdirSync(directory);
  const setConfig = (value: string) => writeFileSync(join(directory, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'ui-rules', name: 'UI rules', scope: 'team', verify: { config: value },
  }));

  setConfig(config);
  const missing = await invoke('pack', 'validate', directory, ...options);
  assert.equal(missing.code, 1, missing.stdout);
  for (const detail of ['ui-rules', 'verify.config', config, directory]) {
    assert.ok(missing.stderr.includes(detail), missing.stderr);
  }

  writeFileSync(join(directory, config), 'export default {};');
  const valid = await invoke('pack', 'validate', directory, ...options);
  assert.equal(valid.code, 0, valid.stderr);

  setConfig(join(root, 'external.config.mjs'));
  const external = await invoke('pack', 'validate', directory, ...options);
  assert.equal(external.code, 0, external.stderr);
});

test('pack validate treats a standalone manifest as a distribution without assets', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const directory = join(root, 'pack');
  const manifest = join(directory, 'svega-pack.json');
  mkdirSync(directory);
  writeFileSync(join(directory, 'asset.json'), '{}');
  const base = { version: 1, id: 'asset-rules', name: 'Asset rules', scope: 'team' };
  for (const asset of ['svega-pack.json', 'asset.json']) {
    for (const [field, capability] of [
      ['contract.openApiSpec', { contract: { openApiSpec: asset } }],
      ['verify.config', { verify: { config: asset } }],
    ] as const) {
      writeFileSync(manifest, JSON.stringify({ ...base, ...capability }));
      const bundled = await invoke('pack', 'validate', directory, ...options);
      assert.equal(bundled.code, 0, bundled.stderr);

      const standalone = await invoke('pack', 'validate', manifest, ...options);
      assert.equal(standalone.code, 1, standalone.stdout);
      assert.match(standalone.stderr, /standalone manifest/);
      for (const detail of [base.id, field, asset, manifest]) {
        assert.ok(standalone.stderr.includes(detail), standalone.stderr);
      }
    }
  }
});

test('pack validate resolves both asset fields within the pack regardless of caller cwd', async (t) => {
  const { cwd, home, root } = fixture(t);
  const caller = join(cwd, 'nested');
  const directory = join(root, 'pack');
  const outside = join(root, 'outside.json');
  const manifest = join(directory, 'svega-pack.json');
  mkdirSync(caller);
  mkdirSync(join(directory, 'folder'), { recursive: true });
  writeFileSync(outside, '{}');
  writeFileSync(join(caller, 'caller-only.json'), '{}');

  for (const [value, reason] of [
    ['link.json', /inside/],
    ['../outside.json', /inside/],
    ['caller-only.json', /no such file/i],
    ['folder', /regular file/],
    [outside, /inside/],
  ] as const) {
    for (const [field, capability] of [
      ['contract.openApiSpec', { contract: { openApiSpec: value } }],
      ['verify.config', { verify: { config: value } }],
    ] as const) {
      if (field === 'verify.config' && value === outside) continue;
      writeFileSync(manifest, JSON.stringify({
        version: 1, id: 'boundary-rules', name: 'Boundary rules', scope: 'team', ...capability,
      }));
      const link = join(directory, 'link.json');
      if (value === 'link.json') symlinkSync(outside, link);
      const result = await invoke('pack', 'validate', '../../pack', '--cwd', caller, '--home', home);
      if (value === 'link.json') rmSync(link);
      assert.equal(result.code, 1, result.stdout);
      assert.match(result.stderr, reason);
      for (const detail of ['boundary-rules', field, value, directory]) {
        assert.ok(result.stderr.includes(detail) || result.stderr.includes(JSON.stringify(detail).slice(1, -1)), result.stderr);
      }
    }
  }
});

test('pack validate inspects a verify config without loading it', async (t) => {
  const { cwd, home, root } = fixture(t);
  const directory = join(root, 'pack');
  const config = 'playwright.config.mjs';
  const sentinel = join(root, 'config-loaded');
  mkdirSync(directory);
  writeFileSync(join(directory, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'ui-rules', name: 'UI rules', scope: 'team', verify: { config: `${'${packDir}'}/${config}` },
  }));
  writeFileSync(join(directory, config), `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(sentinel)}, 'loaded');
    export default {};
  `);
  const valid = await invoke('pack', 'validate', directory, '--cwd', cwd, '--home', home);
  assert.equal(valid.code, 0, valid.stderr);
  assert.equal(existsSync(sentinel), false);
});
