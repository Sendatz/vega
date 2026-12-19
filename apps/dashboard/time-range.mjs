const dateLimit = 8_640_000_000_000_000;

export function resolveRange(range, now) {
  const { from, to } =
    "minutes" in range
      ? { from: now - range.minutes * 60_000, to: now }
      : range;
  if (
    !Number.isSafeInteger(now) ||
    Math.abs(now) > dateLimit ||
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < -dateLimit ||
    from >= to ||
    to > now
  )
    throw new RangeError("Invalid time range");
  return { from, to };
}

export function parseRange(params, now) {
  const values = (name) => {
    const entries = params.getAll(name);
    if (entries.length > 1) throw new RangeError("Duplicate " + name);
    return entries[0];
  };
  const days = values("days");
  const minutes = values("minutes");
  const from = values("from");
  const to = values("to");

  if (from !== undefined || to !== undefined) {
    if (
      days !== undefined ||
      minutes !== undefined ||
      !/^-?\d+$/.test(from) ||
      !/^-?\d+$/.test(to)
    )
      throw new RangeError("Expected only from and to in epoch milliseconds");
    return resolveRange({ from: Number(from), to: Number(to) }, now);
  }
  if (minutes !== undefined) {
    if (days !== undefined || !/^[1-9]\d*$/.test(minutes))
      throw new RangeError("Expected only a positive integer for minutes");
    return resolveRange({ minutes: Number(minutes) }, now);
  }
  if (days !== undefined && !["1", "7", "30"].includes(days))
    throw new RangeError("Expected 1, 7 or 30 days");
  return resolveRange({ minutes: Number(days ?? 1) * 1440 }, now);
}

export function shiftRange(range, direction, now) {
  const { from, to } = resolveRange(range, now);
  const span = to - from;
  const end = direction === 0 ? now : Math.min(now, to + direction * span);
  if (end - span < -dateLimit) return null;
  if (end === now && span % 60_000 === 0) return { minutes: span / 60_000 };
  return { from: end - span, to: end };
}
