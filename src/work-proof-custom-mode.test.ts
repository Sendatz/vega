import test from 'node:test';
import { runCustomModeScenario, scenarios } from './work-proof-custom-mode.test.fixture.js';

for (const scenario of scenarios.slice(0, 2)) {
  test(`custom unit mode ${scenario.name} ${scenario.name === 'unconfigured' ? 'does not advance without configuration' : 'requires real passing assertions'}`, async (t) => {
    await runCustomModeScenario(t, scenario);
  });
}
