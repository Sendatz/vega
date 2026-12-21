import assert from 'node:assert/strict';

import { describe, test } from 'node:test';

import { launchStep } from './step-launch.js';

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const node = quote(process.execPath);

describe('launchStep', () => {
  const throwing = (thrown: unknown): NodeJS.ProcessEnv =>
    Object.freeze({
      get VALUE(): string {
        throw thrown;
      },
    });

  let coercions = 0;
  const coerce = (): never => {
    coercions += 1;
    throw new Error('coerced');
  };
  const hostile: [string, unknown][] = [
    ['a null-prototype object', Object.create(null)],
    ['an object with throwing conversions', { toString: coerce, valueOf: coerce, [Symbol.toPrimitive]: coerce }],
    ['an object whose prototype lookup throws', new Proxy({}, { getPrototypeOf: coerce })],
    ['a symbol', Symbol('thrown')],
    ['text', 'thrown text'],
  ];

  for (const [label, thrown] of hostile) {
    test(`returns a fixed Error when reading the environment throws ${label}`, () => {
      coercions = 0;
      const launched = launchStep(`${node} report.cjs`, process.cwd(), throwing(thrown));
      assert.ok(!launched.ok);
      assert.ok(launched.error instanceof Error);
      assert.equal(launched.error.message, 'Step launch failed with a non-Error value');
      assert.equal(coercions, 0);
    });
  }

  test('keeps a native Error thrown while reading the environment', () => {
    const thrown = new TypeError('unreadable variable');
    const launched = launchStep(`${node} report.cjs`, process.cwd(), throwing(thrown));
    assert.ok(!launched.ok);
    assert.equal(launched.error, thrown);
  });
});
