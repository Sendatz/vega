import assert from 'node:assert/strict';

import { mkdirSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture } from './capability-contract.test.fixture.js';

test('contract compares requests with a live controller under --api-cwd', async (t) => {
  const { root, repo, run } = fixture(t);
  const api = join(root, 'api');
  mkdirSync(api);
  writeFileSync(join(repo, 'client.js'), 'fetch("/items/123");\n');
  const controller = join(api, 'controller.ts');
  writeFileSync(controller, '@Controller("items")\nclass Items { @Get(":id") show() {} }\n');

  const args = ['contract', '--api-cwd', '../api', '--json'];
  assert.match(await run(args), /"checkedCalls": 1/);
  writeFileSync(controller, '@Controller("items")\nclass Items { @Post(":id") create() {} }\n');
  assert.match(await run(args, 1), /"kind": "method-not-found"/);
});
