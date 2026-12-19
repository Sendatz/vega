export function automaticStep(range, step) {
  if (step !== "auto") return step;
  const minutes = "minutes" in range ? range.minutes : (range.to - range.from) / 60_000;
  return Math.abs(minutes - 1440) < 1 ? "1h" : step;
}
