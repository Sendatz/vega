import assert from 'node:assert/strict';
import test from 'node:test';
import type { FeatureMapEntry, TrustStatus, VerifyDriverSpec } from '../types.js';
import type { FeatureDriverOptions } from './feature-driver-types.js';
import { selectFeatureDriver } from './feature-selection.js';

type Options = Parameters<typeof selectFeatureDriver>[1];

const operations = ['baseline', 'change'] as const;
const headMismatch = 'Target worktree HEAD is not the evaluated head commit.';
const noDriver = 'No driver is defined for checkout-cli.';
const duplicated = 'Driver checkout-cli is defined more than once.';
const unauthorized = 'Driver checkout-cli is not authorized by trust policy.';
const noExpected = 'No independent expected value is fixed in trusted policy.';
const badExpected = 'Expected value in trusted policy is not valid JSON.';
const daemon = (request: string): string => `Driver checkout-cli start command requests background daemonization (${request}), which is unsupported. Remove it and run the service in the foreground so the runner can stop it.`;

const entry: FeatureMapEntry = {
  id: 'checkout', coveredFiles: ['src/checkout.ts'], driverId: 'checkout-cli', scenario: 'one item',
};
const driver: VerifyDriverSpec = {
  id: 'checkout-cli', kind: 'cli', exercise: 'run-checkout',
  envTemplate: { SVEGA_EXPECTED_JSON: '2', SVEGA_BEFORE_JSON: '1' },
};

function options(
  drivers: readonly VerifyDriverSpec[] = [driver],
  expected?: FeatureDriverOptions['expected'],
  authorization: Options['authorization'] = { trust: 'trusted', approvedDriverIds: ['checkout-cli'] },
): Options {
  return { drivers, authorization, ...(expected === undefined ? {} : { expected }) };
}

function withEnv(envTemplate: Readonly<Record<string, string>> | undefined): VerifyDriverSpec {
  const { envTemplate: _replaced, ...rest } = driver;
  return envTemplate === undefined ? rest : { ...rest, envTemplate };
}

function reasonFor(
  selected: FeatureMapEntry, given: Options, operation: 'baseline' | 'change' = 'change', headMatches = true,
): string {
  const result = selectFeatureDriver(selected, given, operation, headMatches);
  assert.equal(result.ok, false);
  return result.ok ? '' : result.reason;
}

test('selects the authorized driver and the oracle of each operation', () => {
  assert.deepEqual(selectFeatureDriver(entry, options(), 'change', true), {
    ok: true, driver, oracle: { expected: 2 },
  });
  assert.deepEqual(selectFeatureDriver(entry, options(), 'baseline', true), {
    ok: true, driver, oracle: { expected: 2, before: { value: 1 } },
  });
});

test('picks the one driver named by the feature among others', () => {
  const other: VerifyDriverSpec = { ...driver, id: 'other-cli' };
  const result = selectFeatureDriver(entry, options([other, driver]), 'change', true);
  assert.equal(result.ok && result.driver, driver);
});

test('reports a HEAD mismatch before every other problem', () => {
  const broken = withEnv(undefined);
  for (const operation of operations) {
    for (const drivers of [[], [driver, driver], [{ ...broken, start: 'nohup serve' }]]) {
      const given = options(drivers, undefined, { trust: 'untrusted', approvedDriverIds: [] });
      assert.equal(reasonFor(entry, given, operation, false), headMismatch);
    }
    assert.equal(reasonFor(entry, options(), operation, false), headMismatch);
  }
});

test('requires a driver with the exact id before reading trust', () => {
  const given = options([{ ...driver, id: 'checkout-cli-2' }], { checkout: '2' }, { trust: 'untrusted', approvedDriverIds: [] });
  for (const operation of operations) {
    assert.equal(reasonFor(entry, given, operation), noDriver);
    assert.equal(reasonFor(entry, options([]), operation), noDriver);
  }
});

test('rejects duplicate drivers without falling through to either definition', () => {
  const pairs: ReadonlyArray<readonly VerifyDriverSpec[]> = [
    [driver, driver],
    [withEnv(undefined), driver],
    [driver, { ...driver, start: 'nohup serve' }],
  ];
  for (const drivers of pairs) {
    for (const trust of ['trusted', 'untrusted'] as const) {
      const given = options(drivers, undefined, { trust, approvedDriverIds: ['checkout-cli'] });
      for (const operation of operations) assert.equal(reasonFor(entry, given, operation), duplicated);
    }
  }
});

test('requires trusted policy and the exact driver id in the approved list', () => {
  const refused: ReadonlyArray<readonly [TrustStatus, readonly string[]]> = [
    ['untrusted', ['checkout-cli']],
    ['changed', ['checkout-cli']],
    ['trusted', []],
    ['trusted', ['*']],
    ['trusted', ['checkout-*']],
    ['trusted', ['checkout']],
    ['trusted', ['CHECKOUT-CLI']],
  ];
  const unsafe = { ...withEnv(undefined), start: 'nohup serve' };
  for (const [trust, approvedDriverIds] of refused) {
    for (const operation of operations) {
      const given = options([unsafe], undefined, { trust, approvedDriverIds });
      assert.equal(reasonFor(entry, given, operation), unauthorized, `${trust} ${approvedDriverIds.join()}`);
    }
  }
});

test('rejects a daemonizing start command before reading the expected value', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['nohup serve', 'nohup'],
    ['serve --daemon-off && setsid serve', 'setsid'],
    ['serve --detach', '--detach'],
  ];
  for (const [start, request] of cases) {
    for (const operation of operations) {
      const given = options([{ ...withEnv(undefined), start }]);
      assert.equal(reasonFor(entry, given, operation), daemon(request), start);
    }
  }
  const foreground = selectFeatureDriver(entry, options([{ ...driver, start: 'serve --detach=false' }]), 'change', true);
  assert.equal(foreground.ok, true);
});

test('prefers the explicit expected value of the feature over the driver value', () => {
  const result = selectFeatureDriver(entry, options([driver], { checkout: '3' }), 'change', true);
  assert.deepEqual(result.ok && result.oracle, { expected: 3 });
  const unrelated = selectFeatureDriver(entry, options([driver], { other: '3' }), 'change', true);
  assert.deepEqual(unrelated.ok && unrelated.oracle, { expected: 2 });
});

test('keeps an empty explicit or driver value as invalid input', () => {
  for (const operation of operations) {
    assert.equal(reasonFor(entry, options([driver], { checkout: '' }), operation), badExpected);
    assert.equal(reasonFor(entry, options([withEnv({ SVEGA_EXPECTED_JSON: '' })]), operation), badExpected);
  }
});

test('requires an expected value in the policy or the driver', () => {
  for (const given of [options([withEnv(undefined)]), options([withEnv({ SVEGA_BEFORE_JSON: '1' })], {})]) {
    for (const operation of operations) assert.equal(reasonFor(entry, given, operation), noExpected);
  }
});

test('reads an own expected value whose name matches an inherited property', () => {
  for (const id of ['constructor', 'toString', '__proto__']) {
    const named: FeatureMapEntry = { ...entry, id };
    const expected = Object.fromEntries([[id, '5']]);
    const result = selectFeatureDriver(named, options([driver], expected), 'change', true);
    assert.deepEqual(result.ok && result.oracle, { expected: 5 }, id);
    const fallback = selectFeatureDriver(named, options([driver], {}), 'change', true);
    assert.deepEqual(fallback.ok && fallback.oracle, { expected: 2 }, id);
    assert.equal(reasonFor(named, options([withEnv(undefined)], {})), noExpected, id);
  }
});

test('ignores inherited expected and before values', () => {
  const policy: Record<string, string> = Object.create({ checkout: '9' });
  const fallback = selectFeatureDriver(entry, options([driver], policy), 'change', true);
  assert.deepEqual(fallback.ok && fallback.oracle, { expected: 2 });
  assert.equal(reasonFor(entry, options([withEnv(undefined)], policy)), noExpected);

  const inheritedExpected: Record<string, string> = Object.create({ SVEGA_EXPECTED_JSON: '9' });
  assert.equal(reasonFor(entry, options([withEnv(inheritedExpected)])), noExpected);

  const inheritedBefore: Record<string, string> = Object.create({ SVEGA_BEFORE_JSON: '1' });
  inheritedBefore.SVEGA_EXPECTED_JSON = '2';
  assert.equal(
    reasonFor(entry, options([withEnv(inheritedBefore)]), 'baseline'),
    'No approved before observation is fixed in trusted policy.',
  );
});

test('applies the baseline rules of the oracle only to a baseline run', () => {
  const { scenario: _removed, ...unnamed } = entry;
  assert.equal(reasonFor(unnamed, options(), 'baseline'), 'A baseline run needs a named scenario.');
  assert.equal(selectFeatureDriver(unnamed, options(), 'change', true).ok, true);
  const equal = options([withEnv({ SVEGA_EXPECTED_JSON: '2', SVEGA_BEFORE_JSON: '2' })]);
  assert.equal(reasonFor(entry, equal, 'baseline'), 'Approved before observation must differ from the expected value.');
  assert.equal(selectFeatureDriver(entry, equal, 'change', true).ok, true);
});

test('leaves its inputs unchanged', () => {
  const given = options([driver], { checkout: '3' });
  const snapshot = structuredClone({ entry, given });
  selectFeatureDriver(entry, given, 'baseline', true);
  assert.deepEqual({ entry, given }, snapshot);
});
