const test = require("node:test");
const assert = require("node:assert/strict");
const { startDashboard, open, MIN } = require("./browser-fixture.cjs");

const BUDGET_MS = 30_000;
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

function addYesterday(f) {
  const at = (minutesAgo) => new Date(f.now - minutesAgo * MIN).toISOString();
  for (let i = 0; i < 30; i++) {
    const number = 500 + i;
    const mergedAgo = 1500 + i * 30;
    f.items.push({
      id: "task-" + number, title: "Yesterday " + number, stage: "merged", kind: "change", model: "gpt-5",
      createdAt: at(mergedAgo + 10), updatedAt: at(mergedAgo), pr: number,
      landing: { prNumber: number, mergedAt: at(mergedAgo), mergeCommitSha: "sha-" + number }, history: [],
    });
    f.prs.push({ number, createdAt: at(mergedAgo + 10), mergedAt: at(mergedAgo), mergeCommit: { oid: "sha-" + number } });
    f.runs.push({ workflowName: "CI", headSha: "sha-" + number, conclusion: "success", status: "completed", createdAt: at(mergedAgo), updatedAt: at(mergedAgo - 1) });
  }
}

async function trial(t, viewport, hash, steps) {
  const f = await startDashboard(t);
  addYesterday(f);
  const started = Date.now();
  const page = await open(f, hash, { viewport });
  let clicks = 0;
  const click = async (locator) => {
    clicks++;
    await locator.click();
  };
  await steps(page, click);
  assert.ok(clicks <= 2, "clicks: " + clicks);
  assert.ok(Date.now() - started < BUDGET_MS, "elapsed: " + (Date.now() - started));
  assert.deepEqual(f.errors, []);
}

const inspector = (page) => page.locator("aside.inspector");

for (const viewport of viewports) {
  const size = viewport.width + "x" + viewport.height;

  test("longest stopped task is reached in one click at " + size, async (t) => {
    await trial(t, viewport, "#/overview", async (page, click) => {
      const top = page.locator(".top-stale a").first();
      await top.waitFor();
      assert.match(await top.innerText(), /task-103/);
      await click(top);
      const detail = inspector(page);
      await detail.locator("ol.history li").first().waitFor();
      const facts = await detail.locator(".task-facts").innerText();
      assert.match(facts, /現工程\s+1\.3 日/);
      assert.match(await detail.locator(".inspector-status-labels").innerText(), /レビュー待ち/);
    });
  });

  test("offending PRs behind a worsened KPI are reached in two clicks at " + size, async (t) => {
    await trial(t, viewport, "#/overview?last=1440&cmp=previous", async (page, click) => {
      const card = page.locator('[data-kpi="ci"] a.kpi[href]');
      await card.locator(".delta.bad").waitFor();
      for (const id of ["throughput", "cycle"]) await page.locator(`[data-kpi="${id}"] .delta.bad`).waitFor();
      await page.locator('[data-kpi="firstpass"] .delta').getByText("前期間比: データなし").waitFor();
      await click(card);
      const row = page.locator('button.task-name[data-task-id="task-6"]');
      await row.waitFor();
      assert.match(await row.innerText(), /PR #6/);
      assert.equal(await page.locator("button.task-name[data-task-id]").count(), 4);
      await click(row);
      const link = inspector(page).locator("a.inspector-pr-link");
      await link.waitFor();
      assert.equal(await link.getAttribute("href"), "https://github.com/fixture/repo/pull/6");
    });
  });

  test("first review failures show job, attempt and model in one click at " + size, async (t) => {
    await trial(t, viewport, "#/overview", async (page, click) => {
      const card = page.locator('[data-kpi="firstpass"] a.kpi[href]');
      await card.waitFor();
      await click(card);
      const row = page.locator('table[aria-label="レビュー試行"] tr[data-task-row="task-5"]');
      await row.waitFor();
      for (const [cell, text] of [[".col-job", "job-5"], [".col-attempt", "1"], [".col-result", "不合格"]])
        assert.equal((await row.locator(cell).textContent()).trim(), text);
      assert.match(await row.textContent(), /claude-5/);
      assert.equal(await page.locator('table[aria-label="レビュー試行"] tbody tr').count(), 4);
      await click(row.locator("button.task-name"));
      await inspector(page).locator("ol.history li").first().waitFor();
    });
  });

  test("evolution analytics renders its four cards and honest missing-data labels at " + size, async (t) => {
    await trial(t, viewport, "#/analytics?section=evolution", async (page) => {
      for (const id of ["pyramid", "recurring", "backtests", "fixes"])
        await page.locator(`section.chart-frame[data-chart="evolution-${id}"]`).waitFor();
      await page.getByText("回帰記録: 未計測", { exact: true }).waitFor();
      await page.getByText(/svega pack record-fix/).waitFor();
      await page.getByText(/svega pack synth-rule/).waitFor();
      await page.locator("[data-normalization]").getByText("正規化未完了").waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const tabs = await page.locator(".analytics-nav > a").evaluateAll((links) => links.filter((a) => a.scrollWidth > a.clientWidth).map((a) => a.textContent));
      assert.deepEqual(tabs, [], "section tab labels overflow");
    });
  });
}
