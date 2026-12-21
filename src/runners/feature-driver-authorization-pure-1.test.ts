import test, { after, before } from 'node:test';
import { runFeatureDrivers, type FeatureDriverOptions } from './feature-driver.js';
import {
  assertBlocked,
  enterFeatureDriverGitEnv,
  leaveFeatureDriverGitEnv,
  setup,
  touch,
  unauthorized,
} from './feature-driver-authorization.test.fixture.js';

before(() => enterFeatureDriverGitEnv());
after(() => leaveFeatureDriverGitEnv());

test('never runs unapproved, untrusted, undefined or duplicate drivers', async (t) => {
  const { options, driver, marker } = await setup(t);
  const cases: readonly [Partial<FeatureDriverOptions>, string][] = [
    [{ authorization: { trust: 'trusted', approvedDriverIds: [] } }, unauthorized],
    [{ authorization: { trust: 'untrusted', approvedDriverIds: ['d'] } }, unauthorized],
    [{ authorization: { trust: 'changed', approvedDriverIds: ['d'] } }, unauthorized],
    [{ authorization: { trust: 'not-needed', approvedDriverIds: ['d'] } }, unauthorized],
    [{ drivers: [] }, 'No driver is defined for d.'],
    [{ drivers: [driver, { ...driver, exercise: touch }] }, 'Driver d is defined more than once.'],
  ];
  for (const [overrides, reason] of cases) {
    await assertBlocked(await runFeatureDrivers({ ...options, ...overrides }), marker, reason, JSON.stringify(overrides));
  }
});
