import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { auditTsconfigStrictness } from './tsconfig-audit.js';

const ALL_FLAGS = [
  'strict',
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
  'noImplicitReturns',
  'noFallthroughCasesInSwitch',
];

async function withRepo(files: Record<string, unknown>, run: (root: string) => void): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'svega-tsconfig-audit-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(root, name), JSON.stringify(content));
    }
    run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('auditTsconfigStrictness reports a missing tsconfig.json', async () => {
  await withRepo({}, (root) => {
    assert.deepEqual(auditTsconfigStrictness(root), {
      configFound: false,
      enabledFlags: [],
      missingFlags: ALL_FLAGS,
      score: 0,
      recommendations: ['Add a strict tsconfig.json at the repository root.'],
    });
  });
});

test('auditTsconfigStrictness scores 100 when all five flags are true', async () => {
  const compilerOptions = Object.fromEntries(ALL_FLAGS.map((flag) => [flag, true]));
  await withRepo({ 'tsconfig.json': { compilerOptions } }, (root) => {
    assert.deepEqual(auditTsconfigStrictness(root), {
      configFound: true,
      configPath: join(root, 'tsconfig.json'),
      enabledFlags: ALL_FLAGS,
      missingFlags: [],
      score: 100,
      recommendations: [],
    });
  });
});

test('auditTsconfigStrictness resolves flags inherited through extends', async () => {
  await withRepo({
    'tsconfig.base.json': { compilerOptions: { strict: true } },
    'tsconfig.json': { extends: './tsconfig.base.json' },
  }, (root) => {
    const result = auditTsconfigStrictness(root);
    assert.deepEqual(result.enabledFlags, ['strict']);
    assert.equal(result.score, 20);
  });
});

test('auditTsconfigStrictness scores partial flags and recommends the missing ones', async () => {
  const compilerOptions = { strict: true, noImplicitReturns: true, noUncheckedIndexedAccess: false };
  await withRepo({ 'tsconfig.json': { compilerOptions } }, (root) => {
    const result = auditTsconfigStrictness(root);
    const missing = ['noUncheckedIndexedAccess', 'exactOptionalPropertyTypes', 'noFallthroughCasesInSwitch'];
    assert.deepEqual(result.enabledFlags, ['strict', 'noImplicitReturns']);
    assert.deepEqual(result.missingFlags, missing);
    assert.equal(result.score, 40);
    assert.equal(result.recommendations.length, missing.length);
    for (const [index, flag] of missing.entries()) {
      assert.match(result.recommendations[index] ?? '', new RegExp(`"${flag}".*diff-files`));
    }
  });
});
