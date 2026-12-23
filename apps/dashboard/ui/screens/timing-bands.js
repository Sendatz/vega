const legacy = [0, 10, 100, 1000, 5000, 15000, 60000, 300000, 900000, 3600000];
export const bandWidths = ["1000", "5000", "10000", "15000", "30000", "60000"];
export const validBandWidth = (value) => value === "auto" || value === "legacy" || bandWidths.includes(value);

function centralRange(values) {
  let closest = Infinity;
  for (let i = 1; i < values.length; i++) closest = Math.min(closest, values[i] - values[i - 1]);
  const gap = Math.max(8000, Math.min(30000, values[0] / 4), closest * 8);
  let start = 0;
  let best = [0, 0];
  for (let i = 1; i <= values.length; i++) {
    if (i < values.length && values[i] - values[i - 1] < gap) continue;
    if (i - start > best[1] - best[0] + 1) best = [start, i - 1];
    start = i;
  }
  return best[0] === best[1] ? [values[0], values.at(-1)] : best.map((index) => values[index]);
}

function niceWidth(target) {
  const scale = 10 ** Math.floor(Math.log10(target));
  return Math.ceil(scale * [1, 2, 2.5, 5, 10].find((step) => scale * step >= target));
}

function occupiedBands(values, width) {
  const edges = [];
  let end = -Infinity;
  for (const ms of values) {
    const low = Math.floor(ms / width) * width;
    if (low < end) continue;
    if (end < low && edges.length) edges.push(end);
    edges.push(low);
    end = low + width;
    if (edges.length > 28) break;
  }
  return { edges, end, width };
}

export function timingBands(samples, setting) {
  if (setting === "legacy") return { edges: legacy, end: Infinity, width: null };
  const values = [...new Set(samples)].sort((a, b) => a - b);
  if (!values.length) values.push(0);
  const [min, max] = centralRange(values);
  const span = max - min;
  let width = setting === "auto"
    ? niceWidth(Math.max(span / 18, min >= 1000 || span >= 2000 ? 1000 : 1))
    : Number(setting);
  let bands = occupiedBands(values, width);
  while (bands.edges.length > 28) {
    width = niceWidth(width + 1);
    bands = occupiedBands(values, width);
  }
  return bands;
}

export function bandTime(ms) {
  if (ms < 1000) return ms + " ms";
  const minutes = Math.floor(ms / 60000);
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, "0");
  const fraction = String(ms % 1000).padStart(3, "0").replace(/0+$/, "");
  return minutes + ":" + seconds + (fraction ? "." + fraction : "");
}
