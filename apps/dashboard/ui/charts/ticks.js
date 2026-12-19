const countSteps = [1, 2, 5, 10];
const durationSteps = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 720, 1440, 2880, 4320, 10080, 20160, 43200];
export const logDurationTicks = [1, 10, 60, 600, 1440, 10080];
export const rateTicks = [0, 25, 50, 75, 100];

function ladder(max, steps) {
  const top = steps.at(-1);
  if (max <= top * 5) return steps;
  const scale = 10 ** Math.ceil(Math.log10(max / (top * 5)));
  return steps.map((s) => s * scale);
}

export function niceTicks(max, { count = 5 } = {}) {
  if (!Number.isFinite(max) || max <= 0) return [0, 1, 2, 3, 4];
  const raw = max / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(1, (countSteps.map((m) => m * pow).find((s) => s >= raw) ?? 10 * pow));
  return spread(max, Number.isInteger(step) ? step : Math.ceil(step));
}

export function durationTicks(max, { count = 5 } = {}) {
  if (!Number.isFinite(max) || max <= 0) return [0, 15, 30, 45, 60];
  const steps = ladder(max, durationSteps);
  return spread(max, steps.find((s) => max / s <= count) ?? steps.at(-1));
}

function spread(max, step) {
  const ticks = [];
  for (let v = 0; v < max + step && ticks.length < 12; v += step) ticks.push(v);
  return ticks;
}

export function logTicks(max) {
  const ticks = logDurationTicks.filter((t) => t <= Math.max(max, 1));
  const above = logDurationTicks.find((t) => t > max);
  return above ? [...ticks, above] : ticks;
}
