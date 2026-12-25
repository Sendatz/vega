import { job } from './cli-mission-schedule.test.fixture.js';
import { hermeticGitEnv } from './cli-test-runner.test.fixture.js';
import type { AgentJobSpec } from './core/agent-router.js';
import { withAmbientEnv } from './core/signing-env.js';

const target = { id: 'cheap', harness: 'claude' } as const;

export const targets = {
  builderTarget: target, verifierTarget: target,
  routing: { version: 1, targets: [target], strategy: { kind: 'fixed', target: 'cheap' } },
} as const;

export const isolated = <T>(use: () => Promise<T>) => withAmbientEnv({ PATH: process.env.PATH, ...hermeticGitEnv }, use);

export const dependent = (id: string, ...dependsOn: string[]): AgentJobSpec => ({ ...job(id, id), dependsOn });
