import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import { recheckLandedFeatures } from './post-merge-recheck.js';
import { entry, policyDigest, pureFixture, unreadable } from './post-merge-recheck-pure.test.fixture.js';

describe('post-merge recheck', () => {
const inherited = process.env;
before(() => {
  process.env = {
    ...Object.fromEntries(Object.entries(inherited).filter(([name]) => !name.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'core.attributesFile', GIT_CONFIG_VALUE_1: '/dev/null',
  };
});
after(() => { process.env = inherited; });

test('keeps absent coverage separate from a selected feature without approval', async (t) => {
  const { options, policy, calls } = await pureFixture(t);
  const noMap = await recheckLandedFeatures({
    ...options, loadPolicy: async () => ({ ...policy, featureMap: [{ ...entry, required: false }] }),
  });
  assert.deepEqual(noMap, {
    status: 'not-proven', selected: [], regressed: [], unproven: [], unscoped: true, policyDigest,
    reasons: ['No required feature map is defined at the merged commit.'],
  });
  const refused = await recheckLandedFeatures({
    ...options, loadPolicy: async () => ({ ...policy, isTrusted: () => false }),
  });
  assert.deepEqual(refused, {
    status: 'not-proven', selected: ['rename'], regressed: [], unproven: ['rename'], unscoped: false, policyDigest,
    reasons: ['Feature rename comes from a pack that is not trusted.'],
  });
  assert.equal(existsSync(calls), false);
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('policy refusal stops selection and removes the disposable checkout', async (t) => {
  const { options, calls } = await pureFixture(t);
  await unreadable({ ...options, loadPolicy: async () => { throw new Error('changed after approval'); } }, /changed after approval/);
  assert.equal(existsSync(calls), false);
  assert.deepEqual(await readdir(options.cacheRoot), []);
});
});
