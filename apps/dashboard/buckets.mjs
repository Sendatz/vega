const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONDAY_OFFSET = 4 * DAY;
const MAX_AUTO_BUCKETS = 240;

export const MAX_BUCKETS = 5000;
export const DEFAULT_TZ_OFFSET_MS = 9 * HOUR;
export const STEPS = Object.freeze({
  "1m": MINUTE,
  "5m": 5 * MINUTE,
  "15m": 15 * MINUTE,
  "30m": 30 * MINUTE,
  "1h": HOUR,
  "3h": 3 * HOUR,
  "6h": 6 * HOUR,
  "12h": 12 * HOUR,
  "1d": DAY,
  "1w": WEEK,
});
const stepValues = Object.values(STEPS);

export function parseStep(value) {
  if (value === undefined || value === null || value === "auto") return "auto";
  if (typeof value === "string" && Object.hasOwn(STEPS, value))
    return STEPS[value];
  const number =
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (stepValues.includes(number)) return number;
  throw new RangeError("Unsupported step: " + String(value));
}

export function chooseAutoStep(spanMs) {
  if (!Number.isFinite(spanMs) || spanMs <= 0)
    throw new RangeError("Span must be positive");
  for (const step of stepValues)
    if (Math.ceil(spanMs / step) + 1 <= MAX_AUTO_BUCKETS) return step;
  return WEEK;
}

const alignment = (stepMs) => (stepMs === WEEK ? MONDAY_OFFSET : 0);

export function alignDown(time, stepMs, tzOffsetMs = DEFAULT_TZ_OFFSET_MS) {
  const shift = tzOffsetMs - alignment(stepMs);
  return Math.floor((time + shift) / stepMs) * stepMs - shift;
}

export function buildBuckets(
  from,
  to,
  step = "auto",
  tzOffsetMs = DEFAULT_TZ_OFFSET_MS,
) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to)
    throw new RangeError("Invalid bucket range");
  if (!Number.isSafeInteger(tzOffsetMs) || Math.abs(tzOffsetMs) > 14 * HOUR)
    throw new RangeError("Invalid timezone offset");
  const parsed = parseStep(step);
  const stepMs = parsed === "auto" ? chooseAutoStep(to - from) : parsed;
  if (Math.ceil((to - from) / stepMs) + 1 > MAX_BUCKETS)
    throw new RangeError("Too many buckets");
  const buckets = [];
  let start = from;
  while (start < to) {
    const end = Math.min(alignDown(start, stepMs, tzOffsetMs) + stepMs, to);
    buckets.push({ start, end, partial: end - start < stepMs });
    start = end;
  }
  const last = buckets.at(-1);
  return { stepMs, buckets, partialFrom: last.partial ? last.start : null };
}

export function bucketLocator(buckets, stepMs) {
  const first = buckets[0];
  const last = buckets.at(-1);
  return (time) => {
    if (!(time >= first.start && time < last.end)) return -1;
    if (time < first.end) return 0;
    return Math.min(
      buckets.length - 1,
      1 + Math.floor((time - first.end) / stepMs),
    );
  };
}

export function comparisonRange(from, to, compare = "none") {
  if (compare === "none" || compare === undefined || compare === null)
    return null;
  const span = to - from;
  if (compare === "previous") return { from: from - span, to: from };
  if (compare === "P7D") return { from: from - WEEK, to: to - WEEK };
  throw new RangeError("Unsupported comparison: " + String(compare));
}
