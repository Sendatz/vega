import assert from 'node:assert/strict';
import { Server } from 'node:net';
import test from 'node:test';
import { fixture } from './formal-concurrency.test.fixture.js';
import { runFormalChecks } from './formal.js';

test('manual verification is not a success when no local endpoint can be reserved', async (t) => {
  const { options, calls } = await fixture(t);
  t.mock.method(Server.prototype, 'listen', function (this: Server) {
    process.nextTick(() => this.emit('error', new Error('listen EPERM')));
    return this;
  });
  const report = await runFormalChecks(options);
  assert.equal(report.status, 'inconclusive');
  assert.match(report.results[0]?.detail ?? '', /local Apalache endpoint.*listen EPERM/);
  await assert.rejects(calls(), { code: 'ENOENT' });
});
