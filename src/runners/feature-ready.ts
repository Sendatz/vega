import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import type { VerifyDriverSpec } from '../types.js';
import type { FeatureDriverStep, StepOutcome } from './service-outcome.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 300_000;
const POLL_MS = 100;

export interface ReadinessClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface DiagnoseFeatureInput {
  readonly timeoutMs: number;
  readonly probe: (remainingMs: number) => Promise<StepOutcome>;
  readonly serviceExited?: () => boolean;
  readonly clock?: ReadinessClock;
}

export type DiagnoseFeatureResult =
  | { readonly ready: true; readonly evidence: FeatureDriverStep }
  | { readonly ready: false; readonly evidence: FeatureDriverStep; readonly reason: string };

const MONOTONIC_CLOCK: ReadinessClock = {
  now: () => performance.now(),
  sleep: (ms) => delay(ms),
};

export function boundedTimeout(driver: Pick<VerifyDriverSpec, 'timeoutMs'>): number {
  const requested = driver.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return Number.isFinite(requested) && requested > 0 ? Math.max(1, Math.min(Math.floor(requested), MAX_TIMEOUT_MS)) : DEFAULT_TIMEOUT_MS;
}

export async function diagnoseFeature(input: DiagnoseFeatureInput): Promise<DiagnoseFeatureResult> {
  const { timeoutMs, probe, serviceExited, clock = MONOTONIC_CLOCK } = input;
  const deadline = clock.now() + timeoutMs;
  let budget = timeoutMs;
  for (;;) {
    const { evidence, signal, tail } = await probe(budget);
    if (evidence.exitCode === 0 && !evidence.timedOut && signal === null && clock.now() <= deadline) return { ready: true, evidence };
    if (serviceExited !== undefined && !evidence.timedOut && !serviceExited()) {
      const left = deadline - clock.now();
      if (left > 0) {
        await clock.sleep(Math.min(POLL_MS, left));
        if (!serviceExited()) {
          budget = Math.floor(deadline - clock.now());
          if (budget >= 1) continue;
        }
      }
    }
    return { ready: false, evidence, reason: `Diagnose failed: ${tail.trim() || 'the probe produced no output.'}` };
  }
}
