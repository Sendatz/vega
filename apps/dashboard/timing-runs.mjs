const DAY = 86_400_000;
const dayNumber = (text) => /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(text) / DAY : NaN;
const dayText = (day) => new Date(day * DAY).toISOString().slice(0, 10);
const usable = (run) => typeof run?.workflowName === "string" &&
  Number.isSafeInteger(run.databaseId) && run.databaseId > 0 &&
  [run.createdAt, run.updatedAt].every((at) => typeof at === "string" && Number.isFinite(Date.parse(at)));

export function createRunRecovery(readRuns, { limit, budget = 8 }) {
  const recovered = new WeakMap();

  async function readRange(range, branch) {
    try {
      const listed = await readRuns({ branch, window: range.map(dayText).join("..") });
      if (!Array.isArray(listed)) return { range, rows: [], intact: false, capped: false };
      const rows = listed.filter(usable);
      return { range, rows, intact: rows.length === listed.length, capped: listed.length >= limit };
    } catch {
      return { range, rows: [], intact: false, capped: false };
    }
  }

  async function recover(fetched) {
    const { window, branch, workflowName } = fetched.runQuery;
    const [first, last] = window.split("..").map(dayNumber);
    const runs = [...fetched.runs];
    let complete = first <= last;
    const capped = complete ? [[first, last]] : [];
    let reads = 0;
    while (capped.length && reads + 2 <= budget) {
      const [lo, hi] = capped.pop();
      if (lo === hi) {
        complete = false;
        continue;
      }
      const middle = Math.floor((lo + hi) / 2);
      reads += 2;
      const results = await Promise.all([[lo, middle], [middle + 1, hi]].map((range) => readRange(range, branch)));
      for (const result of results) {
        runs.push(...result.rows.filter((run) => run.workflowName === workflowName));
        if (!result.intact) complete = false;
        if (result.capped) capped.push(result.range);
      }
    }
    return {
      ...fetched,
      runs,
      truncatedFeeds: { ...fetched.truncatedFeeds, runs: !complete || capped.length > 0 },
    };
  }

  return async (fetched) => {
    if (fetched.truncatedFeeds?.runs !== true) return fetched;
    if (!recovered.has(fetched)) recovered.set(fetched, recover(fetched));
    return recovered.get(fetched);
  };
}
