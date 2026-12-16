import assert from 'node:assert/strict';
import test from 'node:test';
import { assertHoldOperator } from './cli-hold-operator.js';

const query = 'query($owner:String!,$name:String!){viewer{login} repository(owner:$owner,name:$name){nameWithOwner viewerCanAdminister}}';

function payload(options: { login?: unknown; nameWithOwner?: unknown; viewerCanAdminister?: unknown; errors?: unknown } = {}): string {
  return JSON.stringify({
    ...(options.errors === undefined ? {} : { errors: options.errors }),
    data: {
      viewer: { login: options.login ?? 'alice' },
      repository: {
        nameWithOwner: options.nameWithOwner ?? 'acme/widget',
        viewerCanAdminister: 'viewerCanAdminister' in options ? options.viewerCanAdminister : true,
      },
    },
  });
}

test('accepts canonical GitHub HTTPS remotes and normalizes the .git suffix', async () => {
  const calls: string[][] = [];
  await assertHoldOperator('https://github.com/acme/widget.git', 'Alice', async (...args: string[]) => {
    calls.push(args);
    return payload({ login: 'alice', nameWithOwner: 'Acme/Widget' });
  });
  assert.deepEqual(calls, [[
    'api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`,
    '-f', 'owner=acme', '-f', 'name=widget',
  ]]);
});

test('passes a safe underscore-leading repository name as a GraphQL variable', async () => {
  const calls: string[][] = [];
  await assertHoldOperator('https://github.com/acme/_widget', 'alice', async (...args: string[]) => {
    calls.push(args);
    return payload({ nameWithOwner: 'acme/_widget' });
  });
  assert.equal(calls[0]?.at(-1), 'name=_widget');
});

test('accepts enterprise HTTPS and SSH remote forms', async () => {
  const remotes: Array<[string, string]> = [
    ['https://ghe.example.com:8443/acme/widget', 'ghe.example.com:8443'],
    ['git@ghe.example.com:acme/widget.git', 'ghe.example.com'],
    ['ssh://git@ghe.example.com/acme/widget', 'ghe.example.com'],
  ];
  for (const [remote, authority] of remotes) {
    const calls: string[][] = [];
    await assertHoldOperator(remote, 'alice', async (...args: string[]) => {
      calls.push(args);
      return payload();
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.[3], authority);
  }
});

test('accepts DNS labels containing digits and a valid non-default HTTPS port', async () => {
  const remotes: Array<[string, string]> = [
    ['https://123.github.example:8443/acme/widget', '123.github.example:8443'],
    ['git@gh1.example:acme/widget', 'gh1.example'],
  ];
  for (const [remote, authority] of remotes) {
    const calls: string[][] = [];
    await assertHoldOperator(remote, 'alice', async (...args: string[]) => {
      calls.push(args);
      return payload();
    });
    assert.equal(calls[0]?.[3], authority);
  }
});

test('normalizes the default HTTPS port', async () => {
  const calls: string[][] = [];
  await assertHoldOperator('https://ghe.example.com:443/acme/widget', 'alice', async (...args: string[]) => {
    calls.push(args);
    return payload();
  });
  assert.equal(calls[0]?.[3], 'ghe.example.com');
});

test('does not retry a refused non-default HTTPS authority without its port', async () => {
  const calls: string[][] = [];
  await assert.rejects(assertHoldOperator('https://ghe.example.com:8443/acme/widget', 'alice', async (...args: string[]) => {
    calls.push(args);
    throw new Error('connection refused');
  }), { message: 'Hold operator verification failed' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[3], 'ghe.example.com:8443');
});

test('rejects non-string remote and operator values before invoking gh', async () => {
  let calls = 0;
  const gh = async () => { calls += 1; return payload(); };
  await assert.rejects(Reflect.apply(assertHoldOperator, undefined, [null, 'alice', gh]), { message: 'Hold operator verification failed' });
  await assert.rejects(Reflect.apply(assertHoldOperator, undefined, ['https://github.com/acme/widget', 42, gh]), { message: 'Hold operator verification failed' });
  assert.equal(calls, 0);
});

test('rejects a different authenticated viewer or repository', async () => {
  for (const response of [payload({ login: 'mallory' }), payload({ nameWithOwner: 'acme/other' })]) {
    await assert.rejects(assertHoldOperator('https://github.com/acme/widget', 'alice', async () => response));
  }
});

test('requires the exact boolean admin result', async () => {
  for (const value of [false, 'true', 1, null, {}]) {
    await assert.rejects(assertHoldOperator('https://github.com/acme/widget', 'alice', async () => payload({ viewerCanAdminister: value })));
  }
});

test('rejects GraphQL errors, malformed responses, and failed transports', async () => {
  const cases: Array<() => Promise<string>> = [
    async () => payload({ errors: [{ message: 'partial result' }] }),
    async () => '{',
    async () => JSON.stringify({ data: { viewer: { login: 'alice' }, repository: null } }),
    async () => { throw new Error('private transport detail'); },
  ];
  for (const gh of cases) await assert.rejects(assertHoldOperator('https://github.com/acme/widget', 'alice', gh));
});

test('rejects malformed remotes and operators before invoking gh', async () => {
  const remotes = [
    'https://github.com/acme/widget/extra', 'https://github.com//widget', 'https://user@github.com/acme/widget',
    'https://github.com/acme/widget?x=1', 'https://github.com/acme/widget#fragment',
    'https://github.com/acme/%77idget', 'https://github.com/-acme/widget', 'https://github.com/acme/..',
    'https://github.com/acme//widget', 'https://github.com/acme/widget\n', 'https://-bad.example/acme/widget',
    'git@github.com:acme/widget:22', 'ssh://alice@github.com/acme/widget', 'ssh://git@github.com:22/acme/widget',
    '--exec=gh',
  ];
  let calls = 0;
  const gh = async () => { calls += 1; return payload(); };
  for (const remote of remotes) await assert.rejects(assertHoldOperator(remote, 'alice', gh), { message: 'Hold operator verification failed' });
  for (const operator of ['', '-alice', 'alice!', 'alice with spaces', 'a'.repeat(40), 'alice--bob']) {
    await assert.rejects(assertHoldOperator('https://github.com/acme/widget', operator, gh), { message: 'Hold operator verification failed' });
  }
  assert.equal(calls, 0);
});

test('rejects IPv4 literal and numeric host forms before invoking gh', async () => {
  const remotes = [
    'https://192.0.2.4/acme/widget',
    'git@192.0.2.4:acme/widget',
    'ssh://git@192.0.2.4/acme/widget',
    'https://192.0.2/acme/widget',
    'https://3232235777/acme/widget',
    'https://0300.0000.0002.0004/acme/widget',
    'https://0xc0.0x00.0x02.0x04/acme/widget',
    'https://acme.123/widget/repo',
  ];
  let calls = 0;
  const gh = async () => { calls += 1; return payload(); };
  for (const remote of remotes) await assert.rejects(assertHoldOperator(remote, 'alice', gh), { message: 'Hold operator verification failed' });
  assert.equal(calls, 0);
});

test('does not include raw input or transport details in failures', async () => {
  const remote = 'https://user:secret@github.com/acme/private-repo';
  const operator = 'secret-operator';
  await assert.rejects(assertHoldOperator(remote, operator, async () => { throw new Error('secret transport payload'); }), error => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Hold operator verification failed');
    assert.equal(error.message.includes('secret'), false);
    return true;
  });
});
