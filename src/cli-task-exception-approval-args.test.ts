import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { seed } from './cli-task-exception-approval.test.fixture.js';
import { exceptionTargetId } from './core/task-exception-target.js';
import { updateWorkStore } from './core/work.js';

test('refuses bad arguments, actors, times and stored targets without a write', async (t) => {
  const s = await seed(t);
  await s.refuses('passed task', /no failed check/);
  await s.fail(s.target);

  for (const name of ['finding', 'by', 'reason', 'proof', 'expires-at']) {
    const flags = s.flags();
    const index = flags.indexOf(`--${name}`);
    await s.refuses(`missing ${name}`, new RegExp(`--${name}`), flags.toSpliced(index, 2));
    await s.refuses(`empty ${name}`, new RegExp(`--${name}`), s.flags({ [name]: ' ' }));
    await s.refuses(`repeated ${name}`, new RegExp(`--${name}`), [...flags, `--${name}=${flags[index + 1]}`]);
  }
  await s.refuses('bare yes', /yes/, ['--yes']);
  await s.refuses('yes added', /yes/, [...s.flags(), '--yes']);
  await s.refuses('supplied target data', /--base/, [...s.flags(), '--base', s.baseSha]);
  await s.refuses('extra operand', /exactly one task ID/, ['task-2', ...s.flags()]);
  await s.refuses('command', /does not take a command/, [...s.flags(), '--', 'true']);
  await s.refuses('wrong finding', /does not match/, s.flags({ finding: 'f'.repeat(64) }));
  await s.refuses('owner', /other than the task owner/, s.flags({ by: 'ana' }));
  await s.refuses('unlisted actor', /authorizedRoots/, s.flags({ by: 'nobody' }));
  await s.refuses('expired', /expiresAt/, s.flags({ 'expires-at': '2001-01-01T00:00:00Z' }));
  await s.refuses('local time', /expiresAt/, s.flags({ 'expires-at': '2099-01-01T00:00:00' }));
  await s.refuses('no root key', /rootSigningKey/, s.flags(), s.fx.env);

  const store: unknown = JSON.parse(readFileSync(s.storePath, 'utf8'));
  const original = JSON.stringify(store);
  for (const mixed of [{ headSha: s.baseSha }, { baseSha: s.headSha }, { taskId: 'task-2' }, { ownerId: 'bo' }]) {
    const exceptionTarget = { ...s.target, ...mixed };
    writeFileSync(s.storePath, original.replace(JSON.stringify(s.target), JSON.stringify(exceptionTarget)));
    assert.notEqual(readFileSync(s.storePath, 'utf8'), original);
    await s.refuses(`mixed ${Object.keys(mixed).join()}`, /Invalid work store/, s.flags({ finding: exceptionTargetId(exceptionTarget) }));
  }
  writeFileSync(s.storePath, original);

  await updateWorkStore(s.storePath, (current) => ({
    store: {
      ...current,
      items: current.items.map((item) => ({
        ...item, activeRun: { kind: 'gate' as const, pid: 1, token: 'run', startedAt: new Date().toISOString() },
      })),
    },
    result: undefined,
  }));
  await s.refuses('active run', /active gate run/);
});
