import test, { after, before } from 'node:test';
import type { VerifyDriverSpec } from '../types.js';
import { runFeatureBaseline, runFeatureDrivers } from './feature-driver.js';
import {
  assertBlocked,
  baseline,
  enterFeatureDriverGitEnv,
  leaveFeatureDriverGitEnv,
  setup,
  touch,
} from './feature-driver-authorization.test.fixture.js';

before(() => enterFeatureDriverGitEnv());
after(() => leaveFeatureDriverGitEnv());

test('a start command that asks to daemonize is refused before any step launches', async (t) => {
  const { options, marker, driver } = await setup(t);
  const reason = /run the service in the foreground/;
  const requests = [
    'true --detach', 'true --daemonize', 'true --daemonize yes', 'true --detach=true', 'true "--detach"',
    'setsid true', 'nohup true &', 'FOO=1 exec /usr/bin/nohup true', 'env A=b setsid -f true',
    'true --daemonize \\\n  yes', 'true --daemonize \\\n  ""', 'true --daemonize \\\n', 'true \\\n  --detach',
    'true --daemonize\nno', 'true --daemonize; no', 'true --daemonize \\\\\n  no', 'true # \\\nsetsid true', 'se\\\ntsid true',
    '2>"$SVEGA_TMP_DIR/start log" nohup true', '>>log <in setsid true', '12> \\\n log nohup true', '2>&1 >|log <>rw nohup true',
    'true --daemonize >log', 'true --daemonize 0>log', 'true --daemonize <&0 yes', 'true --daemonize=yes>log',
    'true --daemonize 2\\\n>log', 'true --daemonize 2\\\n\\\n>log',
  ];
  for (const request of requests) {
    for (const teardown of [touch, `${touch}; exit 7`]) {
      const blocked: VerifyDriverSpec = {
        ...driver, kind: 'api', start: `${touch}; ${request}`, diagnose: touch, exercise: touch, teardown,
      };
      const report = await runFeatureDrivers({ ...options, drivers: [blocked] });
      await assertBlocked(report, marker, reason, JSON.stringify({ request, teardown }));
    }
  }
  const beforeRun = await baseline(t);
  const drivers = [{ ...beforeRun.driver, start: `${touch}; true --detach` }];
  await assertBlocked(await runFeatureBaseline({ ...beforeRun.options, drivers }), beforeRun.marker, reason);
});
