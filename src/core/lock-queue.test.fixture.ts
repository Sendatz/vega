import type { TestContext } from 'node:test';

type AlarmState = 'pending' | 'fired' | 'cancelled';
export type AlarmCounts = Readonly<Record<AlarmState, number>>;

export const settle = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

export function recordAlarms(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const delays: number[] = [];
  const states = new Map<NodeJS.Timeout, AlarmState>();
  t.mock.method(globalThis, 'setTimeout', (run: () => void, ms: number) => {
    delays.push(ms);
    const token: NodeJS.Timeout = schedule(() => {
      states.set(token, 'fired');
      run();
    }, ms);
    states.set(token, 'pending');
    return token;
  });
  t.mock.method(globalThis, 'clearTimeout', (token?: NodeJS.Timeout) => {
    if (token !== undefined && states.get(token) === 'pending') states.set(token, 'cancelled');
    cancel(token);
  });
  const count = (state: AlarmState): number => [...states.values()].filter((entry) => entry === state).length;
  return {
    delays,
    alarms: (): AlarmCounts => ({ pending: count('pending'), fired: count('fired'), cancelled: count('cancelled') }),
  };
}

export function virtualClock(t: TestContext) {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  return {
    ...recordAlarms(t),
    jump: (ms: number): void => { now += ms; },
    async advance(ms: number): Promise<void> {
      for (let elapsed = 0; elapsed < ms; elapsed += 25) {
        now += 25;
        t.mock.timers.tick(25);
        await settle();
      }
    },
  };
}
