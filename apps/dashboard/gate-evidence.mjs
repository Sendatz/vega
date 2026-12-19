const text = (value) => (typeof value === "string" ? value : "");

export function classifyGateEvidence(evidence) {
  const lines = (Array.isArray(evidence) ? evidence : [evidence])
    .flatMap((value) => text(value).split(/[\n,;]+/))
    .map((value) => value.trim())
    .filter(Boolean);
  const implementation = lines.filter(
    (line) =>
      /\b(?:AssertionError|ERR_ASSERTION)\b|\bExpected .+ to (?:equal|deepEqual|match|strictEqual)\b/i.test(line) ||
      /\bTS\d{3,5}\b/.test(line) ||
      /\beslint\b.*\b(?:error|problem|problems)\b/i.test(line),
  );
  const infrastructure = lines.filter(
    (line) =>
      /\bENOSPC\b|\brunner unavailable\b|\bno runner available\b|\bnetwork is unreachable\b|\bnetwork setup failed\b/i.test(line),
  );
  const reasons = [...new Set([...implementation, ...infrastructure])];
  return {
    labels: [
      ...(implementation.length ? ["implementation"] : []),
      ...(infrastructure.length ? ["infrastructure"] : []),
    ],
    reasons,
  };
}

export function classifyHistoryGate(event, lastGate) {
  if (event?.cause !== "gate" || event.to !== "in-progress") return { labels: [], reasons: [] };
  return classifyGateEvidence([
    event.note,
    ...(lastGate?.failing ?? []),
  ]);
}

export function parentPullRequest(child, pullRequests) {
  if (
    !child ||
    child.state !== "OPEN" ||
    child.isCrossRepository !== false ||
    !Number.isSafeInteger(child.number) || child.number <= 0 ||
    typeof child.baseRefName !== "string" || !child.baseRefName ||
    typeof child.headRefName !== "string" || !child.headRefName ||
    child.baseRefName === child.headRefName ||
    /^(?:main|master)$/i.test(child.baseRefName)
  )
    return null;
  const matches = (pullRequests ?? []).filter(
    (candidate) =>
      candidate.number !== child.number &&
      candidate.state === "OPEN" &&
      candidate.isCrossRepository === false &&
      Number.isSafeInteger(candidate.number) && candidate.number > 0 &&
      typeof candidate.baseRefName === "string" && candidate.baseRefName.length > 0 &&
      candidate.headRefName !== candidate.baseRefName &&
      candidate.headRefName === child.baseRefName,
  );
  return matches.length === 1 ? matches[0].number : null;
}
