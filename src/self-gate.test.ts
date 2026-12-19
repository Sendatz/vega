import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('self-gate runs dependency-cruiser without a shell shim', async (t) => {
  const project = fileURLToPath(new URL('..', import.meta.url));
  const fixture = await mkdtemp(join(tmpdir(), 'svega-self-gate-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  for (const dir of ['scripts', 'src', 'node_modules']) await mkdir(join(fixture, dir));
  for (const file of ['scripts/self-gate.mjs', '.dependency-cruiser.cjs', 'tsconfig.json']) {
    await copyFile(join(project, file), join(fixture, file));
  }
  for (const name of ['dependency-cruiser', 'typescript']) {
    await symlink(await realpath(join(project, 'node_modules', name)), join(fixture, 'node_modules', name), 'junction');
  }
  await writeFile(join(fixture, 'src', 'types.ts'), 'export type Example = string;\n');
  const script = join(fixture, 'scripts', 'self-gate.mjs');
  const output = execFileSync(process.execPath, [script], { cwd: fixture, encoding: 'utf8' });
  assert.match(output, /self-gate pass/);

  await mkdir(join(fixture, 'src', 'core'), { recursive: true });
  await writeFile(join(fixture, 'src', 'core', 'git.ts'), 'export const g = 1;\n');
  await writeFile(
    join(fixture, 'src', 'core', 'pack-bootstrap.ts'),
    "import { execFile } from 'node:child_process';\nimport { g } from './git.js';\nexport const x = [execFile, g];\n",
  );
  let failed = false;
  try {
    execFileSync(process.execPath, [script], { cwd: fixture, encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    failed = true;
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : '';
    assert.match(stderr, /bootstrap-scanner-no-exec/);
    assert.match(stderr, /child_process/);
    assert.match(stderr, /src\/core\/git\.ts/);
  }
  assert.equal(failed, true);

  await rm(join(fixture, 'src', 'core', 'pack-bootstrap.ts'));
  await writeFile(join(fixture, 'scripts', 'run-tests.mjs'), '// runner marker\n');
  assert.throws(
    () => execFileSync(process.execPath, [script], { cwd: fixture, encoding: 'utf8', stdio: 'pipe' }),
    /self\/test-budget-baseline/,
  );

  await writeFile(join(fixture, 'src', 'legacy.test.ts'), 'export const legacy = 1;\n');
  await writeFile(
    join(fixture, 'scripts', 'test-budget-baseline.json'),
    JSON.stringify({
      schemaVersion: 1,
      newUnitDefaults: { maxCases: 64, maxSourceBytes: 131072, allowedEffects: ['spawn'] },
      ratchetCeilings: { maxLegacyUnits: 1, maxTotalLegacyCases: 5, maxTotalLegacySourceBytes: 100 },
      legacyUnits: {
        'src/legacy.test.ts': { maxCases: 5, maxSourceBytes: 100, allowedEffects: ['spawn'] },
      },
    }),
  );
  assert.throws(
    () => execFileSync(process.execPath, [script], { cwd: fixture, encoding: 'utf8', stdio: 'pipe' }),
    /newUnitDefaults\.allowedEffects must be empty/,
  );
});
