import assert from 'node:assert/strict';

import { after, before, test } from 'node:test';

import { withCandidate } from './candidate.js';

import {
  aliases,
  assertCleanCheckout,
  assertRejected,
  collisions,
  commitOf,
  enterCandidateCheckoutGitEnv,
  fixture,
  leaveCandidateCheckoutGitEnv,
  writeTree,
} from './candidate-checkout.test.fixture.js';

before(() => enterCandidateCheckoutGitEnv());

after(() => leaveCandidateCheckoutGitEnv());

for (const { name, names, tree } of collisions.slice(0, 6)) {
  test(`materializes distinct files or nothing: ${name}`, async (t) => {
    const f = await fixture(t);
    const headSha = commitOf(f.repo, f.base, writeTree(f.repo, tree));
    if (await aliases(f.root, ...names)) return assertRejected(f, headSha, /materialize/);
    let calls = 0;
    await withCandidate({ ...f.input, headSha, materialize: true }, async (c) => {
      calls++;
      assertCleanCheckout(c);
    });
    assert.equal(calls, 1);
  });
}
