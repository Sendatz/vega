export function validRange(range, log = false) {
  return Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) &&
    range[0] < range[1] && Number.isFinite(range[1] - range[0]) && (!log || range[0] > 0);
}

export function fitRange(values, log = false) {
  let low = Infinity;
  let high = -Infinity;
  for (const value of values) {
    if (!Number.isFinite(value) || (log && value <= 0)) continue;
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  if (!Number.isFinite(low)) return null;
  const min = log ? Math.log(low) : low;
  const max = log ? Math.log(high) : high;
  const pad = (max - min) * 0.06 || (log ? Math.log(2) : Math.abs(max) * 0.06 || 1);
  const range = log ? [Math.exp(min - pad), Math.exp(max + pad)] : [low >= 0 ? Math.max(0, min - pad) : min - pad, max + pad];
  return validRange(range, log) ? range : null;
}

export function zoomRange(range, factor, anchor, log = false) {
  if (!validRange(range, log) || !Number.isFinite(factor) || factor <= 0) return null;
  const [min, max] = log ? range.map(Math.log) : range;
  const center = min + (max - min) * Math.max(0, Math.min(1, anchor));
  const next = [center + (min - center) * factor, center + (max - center) * factor];
  const bounds = log ? next.map(Math.exp) : next;
  return validRange(bounds, log) && next[1] - next[0] > Math.max(Math.abs(next[0]), Math.abs(next[1]), 1e-12) * 1e-10 ? bounds : null;
}
