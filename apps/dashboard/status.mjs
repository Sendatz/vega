export const stageNames = {
  created: "作成済み",
  "base-result-recorded": "ベース確認済み",
  "in-progress": "作業中",
  "checks-passed": "チェック通過",
  "review-passed": "レビュー通過",
  merged: "マージ済み",
  stopped: "停止",
};

function transitions(item) {
  const created = Date.parse(item.createdAt);
  const merged = Date.parse(item.landing?.mergedAt);
  const stopped = Date.parse(item.stop?.at);
  const events = [];
  function add(at, to) {
    if (!Number.isFinite(at) || at < created || !Object.hasOwn(stageNames, to))
      return;
    events.push({ at, to });
  }
  for (const event of item.history ?? []) {
    if (event.to === "merged" && Number.isFinite(merged)) continue;
    if (event.to === "stopped" && Number.isFinite(stopped)) continue;
    add(Date.parse(event.at), event.to);
  }
  add(stopped, "stopped");
  add(merged, "merged");
  events.sort((a, b) => a.at - b.at);
  const last = events.at(-1);
  const updated = Date.parse(item.updatedAt);
  if (!last || (updated >= last.at && last.to !== item.stage))
    add(updated, item.stage);
  if (
    Number.isFinite(created) &&
    (events.length || Object.hasOwn(stageNames, item.stage)) &&
    events[0]?.at !== created
  )
    events.unshift({ at: created, to: "created" });
  return events;
}

export function statusSeries(items, series) {
  if (!series.length) return [];
  const empty = Object.fromEntries(
    Object.keys(stageNames).map((key) => [key, 0]),
  );
  const boundaries = [series[0].start, ...series.map((bin) => bin.end)];
  const times = boundaries.map(Date.parse);
  const points = boundaries.map((at) => ({ at, ...empty, total: 0 }));
  for (const item of items) {
    const events = transitions(item);
    let index = 0;
    let stage;
    for (const [i, end] of times.entries()) {
      while (index < events.length && events[index].at < end) {
        const { to } = events[index++];
        if (stage !== "merged" && (stage !== "stopped" || to === "merged"))
          stage = to;
      }
      if (stage) {
        points[i][stage]++;
        points[i].total++;
      }
    }
  }
  return points;
}
