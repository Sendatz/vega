import assert from 'node:assert/strict';
import test from 'node:test';
import type { ArchitecturePolicySpec, PackScope, PolicyPackManifest } from '../types.js';
import { ArchitecturePolicyError, parseArchitecturePolicySpec } from './architecture-policy.js';
import { countLockedManifestRules, formatPolicyExplainText, mergePolicyPacks, validatePolicyPack } from './policy-pack.js';

const modules = [
  { id: 'core', root: 'src/core', allow: [] },
  { id: 'ui', root: 'src/ui', allow: ['core'] },
];
const retired = [{ module: 'core', export: 'oldFetch', replacement: 'fetchData' }];
const replacement = [{ id: 'all', root: 'src', allow: [] }];

function pack(scope: PackScope, architecture?: ArchitecturePolicySpec): PolicyPackManifest {
  return { version: 1, id: `${scope}-pack`, name: scope, scope, ...(architecture === undefined ? {} : { architecture }) };
}

function entry(scope: PackScope, architecture?: ArchitecturePolicySpec) {
  return { manifest: pack(scope, architecture), source: `test:${scope}` };
}

test('policy packs accept an architecture policy with and without retired exports', () => {
  assert.deepEqual(validatePolicyPack(pack('org', { modules, retired })).architecture, { modules, retired });
  assert.deepEqual(validatePolicyPack(pack('org', { modules })).architecture, { modules });
  assert.deepEqual(parseArchitecturePolicySpec({ modules, enforce: 'advisory' }), { modules, retired: [], enforce: 'advisory' });
});

test('policy packs reject malformed architecture policies and name the field', () => {
  const invalid: readonly (readonly [unknown, RegExp])[] = [
    [null, /policy must be an object/],
    [{ retired }, /policy\.modules must be an array/],
    [{ modules, retired: {} }, /policy\.retired must be an array/],
    [{ modules, extra: true }, /unknown key "extra"/],
    [{ modules, enforce: 'strict' }, /policy\.enforce must be one of/],
    [{ modules: [{ id: 'core', root: '../core', allow: [] }] }, /modules\[0\]\.root must not contain/],
    [{ modules: [{ id: 'core', root: 'src/core', allow: ['missing'] }] }, /allows unknown module "missing"/],
  ];
  for (const [architecture, issue] of invalid) {
    assert.throws(() => parseArchitecturePolicySpec(architecture), ArchitecturePolicyError);
    assert.throws(() => validatePolicyPack({ ...pack('org'), architecture }), (error: Error) =>
      error.message.startsWith('pack.architecture: ') && issue.test(error.message));
  }
});

test('later layers replace an unlocked architecture policy and silent layers keep it', () => {
  const inherited = mergePolicyPacks([entry('org', { modules, retired }), entry('team')]);
  assert.equal(inherited.architecture?.origin.packId, 'org-pack');
  assert.deepEqual(inherited.architecture?.retired, retired);
  const replaced = mergePolicyPacks([entry('org', { modules, retired })], { overlay: { architecture: { modules: replacement } } });
  assert.deepEqual(replaced.architecture?.modules, replacement);
  assert.deepEqual(replaced.architecture?.retired, []);
  assert.equal(replaced.architecture?.origin.scope, 'repo');
  assert.ok(!replaced.lockedRuleIds.includes('architecture/policy'));
});

test('a repository overlay cannot replace a locked organization architecture policy', () => {
  const locked = { modules, enforce: 'locked' } as const;
  for (const enforce of ['advisory', 'locked'] as const) {
    const resolved = mergePolicyPacks([entry('org', locked)], { overlay: { architecture: { modules: replacement, enforce } } });
    assert.deepEqual(resolved.architecture?.modules, modules);
    assert.equal(resolved.architecture?.enforce, 'locked');
    assert.equal(resolved.architecture?.origin.packId, 'org-pack');
    assert.ok(resolved.lockedRuleIds.includes('architecture/policy'));
  }
  assert.equal(countLockedManifestRules(pack('org', locked)), 1);
});

test('policy explain describes the architecture policy only when one is configured', () => {
  const text = formatPolicyExplainText(mergePolicyPacks([entry('org', { modules, retired, enforce: 'locked' })]));
  assert.match(text, /^Architecture:\n  2 modules, 1 retired exports \(org\/org-pack, locked\)$/m);
  assert.doesNotMatch(formatPolicyExplainText(mergePolicyPacks([entry('org')])), /Architecture/);
});
