import { stageNames } from "../status.mjs";

export { stageNames };
export const ciNames = { success: "成功", failure: "失敗", pending: "保留" };
export const stageOrder = [
  "created",
  "base-result-recorded",
  "in-progress",
  "checks-passed",
  "review-passed",
];

export const taskStageNames = {
  ...stageNames,
  created: "起票済み",
  "in-progress": "着手中",
  "checks-passed": "レビュー待ち",
  "review-passed": "マージ待ち",
};

const numberFormats = new Map();
function numberFormat(digits) {
  if (!numberFormats.has(digits))
    numberFormats.set(
      digits,
      new Intl.NumberFormat("ja-JP", { maximumFractionDigits: digits }),
    );
  return numberFormats.get(digits);
}

export const number = (value, unit = "", digits = 1) =>
  value == null ? "—" : numberFormat(digits).format(value) + unit;

export const count = (value) => (value ?? 0).toLocaleString("ja-JP");

export function duration(minutes) {
  if (minutes == null) return "—";
  const size = Math.abs(minutes);
  if (size >= 1440) return number(minutes / 1440, " 日");
  if (size >= 60) return number(minutes / 60, " 時間");
  if (size > 0 && size < 1 / 60) return number(minutes * 60000, " ms");
  if (size > 0 && size < 1) return number(minutes * 60, " 秒");
  return number(minutes, " 分");
}

export const zones = {
  "Asia/Tokyo": "Asia/Tokyo",
  local: "ローカル",
  UTC: "UTC",
};
let zone = "Asia/Tokyo";
const formatters = new Map();

export function setZone(next) {
  zone = Object.hasOwn(zones, next) ? next : "Asia/Tokyo";
  formatters.clear();
}
export const getZone = () => zone;
export const zoneName = () =>
  zone === "local"
    ? new Intl.DateTimeFormat("ja-JP", { timeZoneName: "short" })
        .formatToParts(new Date())
        .find((p) => p.type === "timeZoneName")?.value ?? "ローカル"
    : zone === "UTC"
      ? "UTC"
      : "JST";

function formatter(options) {
  const key = zone + JSON.stringify(options);
  if (!formatters.has(key))
    formatters.set(
      key,
      new Intl.DateTimeFormat("ja-JP", {
        ...(zone === "local" ? {} : { timeZone: zone }),
        ...options,
      }),
    );
  return formatters.get(key);
}

export const zoned = (options) => ({
  format: (value) => formatter(options).format(new Date(value)),
});

export function tzOffsetMin(at = Date.now()) {
  if (zone === "UTC") return 0;
  if (zone === "local") return -new Date(at).getTimezoneOffset();
  const parts = formatter({
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(at));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - Math.floor(at / 1000) * 1000) / 60000);
}

const dayTime = { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" };
export const time = (value) => (value ? formatter(dayTime).format(new Date(value)) : "—");
export const exactTime = (value) =>
  value
    ? formatter({ dateStyle: "medium", timeStyle: "medium" }).format(new Date(value)) + " " + zoneName()
    : "—";
export const clock = (value) =>
  formatter({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(value));
export const dayLabel = (value) => formatter({ month: "numeric", day: "numeric" }).format(new Date(value));

export function axisTime(value, stepMs, spanMs) {
  if (stepMs >= 86_400_000 || spanMs > 3 * 86_400_000) return dayLabel(value);
  return spanMs > 86_400_000 ? dayLabel(value) + " " + clock(value) : clock(value);
}

export const usesDateAndClock = (stepMs, spanMs) => stepMs < 86_400_000 && spanMs > 86_400_000;

export function timePlotLabel(value, stepMs, spanMs) {
  if (usesDateAndClock(stepMs, spanMs)) return dayLabel(value) + "\n" + clock(value);
  return axisTime(value, stepMs, spanMs);
}

export const stageName = (key) => stageNames[key] ?? key ?? "不明";
export const taskTitle = (task) => task.title || task.id;
export const pct = (value, digits = 1) => (value == null ? "—" : number(value, "%", digits));
export const stepLabel = (ms) => {
  const hours = ms / 3_600_000;
  if (ms >= 604_800_000) return "1週";
  if (ms >= 86_400_000) return ms / 86_400_000 + "日";
  if (hours >= 1) return hours + "時間";
  return ms / 60_000 + "分";
};
