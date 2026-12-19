const assert = require("node:assert/strict");
const { test } = require("node:test");
const { startDashboard, open } = require("./browser-fixture.cjs");

const longBody = "Original task text.\n\n" + "a".repeat(300) + "\n".repeat(80) + "End of task.";
const config = (translation) => ({ provider: "apple", model: "apple-intelligence", summary: "off", translation });

test("stored language and retry stay above long task text on touch and desktop", async (t) => {
  let requests = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const f = await startDashboard(t, {
    ai: {
      settings: async () => config("manual"),
      generate: async () => {
        if (++requests === 1) {
          await pending;
          throw new Error("offline failure");
        }
        return { text: "## 新しい訳文\n\n**翻訳済み**" };
      },
    },
  });
  Object.assign(f.items.find(({ id }) => id === "task-4"), {
    contract: longBody,
    descriptionJa: "保存済みの訳文。" + "\n".repeat(80) + "末尾。",
  });
  for (const width of [320, 390, 1440]) {
    const page = await open(f, "#/tasks?task=task-4&pane=content", {
      viewport: { width, height: 720 },
      hasTouch: width < 1000,
    });
    const fold = page.locator(".inspector details.fold").filter({ hasText: "タスクの内容" });
    const language = fold.getByRole("radiogroup", { name: "本文の言語" });
    const translate = fold.getByRole("button", { name: "AI で訳し直す" });
    const copy = fold.locator(".task-body > .markdown-copy");
    await translate.waitFor();
    assert.match(await copy.textContent(), /^保存済みの訳文/);
    assert.equal(await page.locator(".inspector summary").getByText("やさしい要約").count(), 0);
    await language.getByRole("radio", { name: "訳文" }).press("ArrowRight");
    assert.equal(await copy.textContent(), longBody);
    assert.ok((await translate.boundingBox()).y < (await copy.boundingBox()).y);
    assert.equal(await copy.evaluate((node) => getComputedStyle(node).userSelect), "text");
    assert.ok(await fold.evaluate((node) => node.scrollWidth <= node.clientWidth));
    if (width < 1000) {
      for (const control of [translate, fold.locator("summary"), ...await language.getByRole("radio").all()]) {
        const { width: w, height: h } = await control.boundingBox();
        assert.ok(w >= 48 && h >= 48, `${width}px: ${w} × ${h}`);
      }
    }
    if (width === 320) {
      await translate.tap();
      await fold.getByRole("status").getByText("翻訳を作成中…").waitFor();
      assert.equal(await translate.count(), 0);
      release();
      await fold.getByRole("alert").waitFor();
      await fold.getByRole("button", { name: "再試行" }).tap();
      await language.getByRole("radio", { name: "訳文", exact: true }).tap();
      await copy.getByRole("heading", { name: "新しい訳文" }).waitFor();
      assert.equal(await copy.locator("strong").textContent(), "翻訳済み");
      await language.getByRole("radio", { name: "保存済みの訳文" }).tap();
      assert.match(await copy.textContent(), /^保存済みの訳文/);
      assert.equal(await fold.getByRole("alert").count(), 0);
    }
    await page.close();
  }
  assert.equal(requests, 2);
});

test("off keeps stored translations readable without generation, even for oversized text", async (t) => {
  let requests = 0;
  const f = await startDashboard(t, {
    ai: {
      settings: async () => config("off"),
      generate: async () => { requests++; return { text: "unexpected" }; },
    },
  });
  Object.assign(f.items.find(({ id }) => id === "task-4"), { contract: "c".repeat(16001) });
  const page = await open(f, "#/tasks?task=task-4&pane=content");
  const pane = page.getByRole("complementary", { name: "タスク詳細" });
  await pane.getByRole("radiogroup", { name: "本文の言語" }).waitFor();
  assert.equal(await pane.getByRole("button", { name: /AI で/ }).count(), 0);
  assert.equal(await pane.getByText("やさしい要約").count(), 0);
  assert.equal(requests, 0);
});

test("review and PR language controls stay with their own copy, and an oversized PR offers no AI action", async (t) => {
  let requests = 0;
  const f = await startDashboard(t, {
    ai: {
      settings: async () => config("manual"),
      generate: async () => { requests++; return { text: "unexpected" }; },
    },
  });
  const task = f.items.find(({ id }) => id === "task-4");
  const page = await f.browser.newPage({ viewport: { width: 390, height: 720 }, hasTouch: true });
  await page.route("**/api/v2/tasks/task-4?*", async (route) => {
    const response = await route.fetch();
    const detail = await response.json();
    detail.history.push({
      at: f.now,
      cause: "verdict",
      to: "in-progress",
      noteOriginal: "Original review comment",
      noteJa: "**レビューの訳文**",
    });
    await route.fulfill({ response, json: detail });
  });
  let prLoads = 0;
  const originalPr = "Original PR body\n" + "x".repeat(16001);
  await page.route("**/api/pr?*", async (route) => {
    prLoads++;
    await route.fulfill({
      json: { title: "PR title", state: "OPEN", body: originalPr, bodyJa: "## PR の訳文" },
    });
  });
  await page.goto(f.base + "?refresh=0#/tasks?task=task-4");
  const status = page.locator(".task-current-status");
  const reviewLanguage = status.getByRole("radiogroup", { name: "レビューコメントの言語" });
  const comment = status.locator(".task-history-reason");
  await reviewLanguage.waitFor();
  assert.equal(await comment.locator("strong").textContent(), "レビューの訳文");
  assert.ok((await status.getByRole("button", { name: "AI で訳し直す" }).boundingBox()).y < (await comment.boundingBox()).y);
  await reviewLanguage.getByRole("radio", { name: "原文" }).tap();
  assert.equal(await comment.textContent(), "Original review comment");
  await page.getByRole("radio", { name: "内容" }).tap();
  const disclosure = page.locator(".inspector summary").getByText(`関連 PR #${task.pr} の内容`);
  await disclosure.waitFor();
  assert.equal(prLoads, 0);
  await disclosure.tap();
  const pr = page.locator(".inspector .pr-copy");
  const prLanguage = pr.getByRole("radiogroup", { name: "PR 本文の言語" });
  await pr.getByRole("heading", { name: "PR の訳文" }).waitFor();
  await prLanguage.getByRole("radio", { name: "原文" }).tap();
  const copy = pr.locator(".pr-preview");
  const expand = pr.getByRole("button", { name: "全文を表示" });
  await expand.waitFor();
  assert.ok((await expand.boundingBox()).y < (await copy.boundingBox()).y);
  assert.equal(await copy.textContent(), originalPr);
  assert.equal(await pr.getByRole("button", { name: /AI で/ }).count(), 0);
  assert.equal(requests, 0);
  assert.equal(prLoads, 1);
});

function askSettings(apple, configured = true) {
  return {
    settings: async () => ({
      ...config("off"),
      ...(configured && {
        askProvider: "openai", askModel: "fixture-model", askEffort: "low",
        keyStatus: { openai: true },
      }),
    }),
    prepareTaskAsk: async () => null,
    taskAskApple: apple,
  };
}

test("question composer and examples are reachable on constrained screens", async (t) => {
  for (const apple of [false, true]) {
    const f = await startDashboard(t, { ai: askSettings(apple), engine: "webkit" });
    for (const [width, height] of [[320, 568], [390, 664], [430, 740], [1280, 720], [1440, 900]]) {
      const page = await open(f, "#/tasks?task=task-2&pane=ask", {
        viewport: { width, height }, hasTouch: width < 600,
      });
      const question = page.getByRole("textbox", { name: "質問", exact: true });
      await question.waitFor();
      const send = page.getByRole("button", { name: "送信" });
      const examples = page.getByRole("group", { name: "質問例" }).getByRole("button").first();
      await examples.scrollIntoViewIfNeeded();
      await examples.click();
      await page.getByText("送信設定", { exact: true }).click();
      const picker = page.getByRole("combobox", { name: "使用するモデル" });
      assert.equal(await picker.inputValue(), apple ? "apple" : "");
      assert.equal(await send.isEnabled(), apple);
      await picker.selectOption("configured");
      const consent = page.getByRole("checkbox", { name: /関連 PR/ });
      const controls = [question, send, consent.locator("..")];
      controls.push(picker);
      for (const control of controls) {
        const box = await control.boundingBox();
        const label = `${width}x${height}, Apple=${apple}: ${JSON.stringify(box)}`;
        assert.ok(box && box.y >= 0 && box.y + box.height <= height, label);
        if (width < 600) assert.ok(box.height >= 48, label);
      }
      assert.equal(await consent.isChecked(), false);
      assert.ok((await examples.boundingBox()).height >= (width < 600 ? 48 : 36));
      assert.notEqual(await question.inputValue(), "");
      assert.ok(await send.isEnabled());
      if (apple) {
        await page.getByRole("combobox", { name: "使用するモデル" }).selectOption("apple");
        await page.getByText(/端末内で処理します/).waitFor();
      }
      await page.close();
    }
  }
});

test("question composer stays visible with only Apple available on a short phone", async (t) => {
  const height = 568;
  const f = await startDashboard(t, { ai: askSettings(true, false), engine: "webkit" });
  const page = await open(f, "#/tasks?task=task-2&pane=ask", {
    viewport: { width: 320, height }, hasTouch: true,
  });
  const question = page.getByRole("textbox", { name: /^(追加の)?質問$/ });
  const send = page.getByRole("button", { name: /^(送信|再試行)$/ });
  const assertComposerVisible = async () => {
    for (const control of [question, send]) {
      const box = await control.boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= height && box.height >= 48,
        JSON.stringify(box));
    }
  };
  await question.waitFor();
  await assertComposerVisible();
  assert.ok(await page.locator(".inspector-body").evaluate((body) =>
    body.scrollHeight <= body.clientHeight + 1));
  assert.ok(await send.isDisabled());

  await page.getByText("送信設定", { exact: true }).click();
  await page.getByRole("combobox", { name: "使用するモデル" }).selectOption("apple");
  await page.getByRole("checkbox", { name: /関連 PR/ }).check();
  await page.getByText(/関連 PR の本文を端末内で処理します/).waitFor();
  await page.getByText("送信設定", { exact: true }).click();
  await assertComposerVisible();

  let calls = 0;
  await page.route("**/api/task-ask?*", async (route) => {
    if (++calls === 1) await route.fulfill({ status: 409 });
    else await route.fulfill({ json: { answer: "回答\n".repeat(30), sources: ["task"] } });
  });
  await question.fill("質問 1");
  await send.click();
  await page.getByRole("alert").waitFor();
  await assertComposerVisible();
  await send.click();
  await page.getByRole("heading", { name: "質問 1", exact: true }).waitFor();
  await page.locator(".task-ask-answer").waitFor();
  await assertComposerVisible();
});

test("question replies follow the newest answer and preserve earlier reading position", async (t) => {
  const f = await startDashboard(t, { ai: askSettings(true), engine: "webkit" });
  const page = await open(f, "#/tasks?task=task-2&pane=ask", {
    viewport: { width: 320, height: 568 }, hasTouch: true,
  });
  let releaseFifth;
  const fifth = new Promise((resolve) => { releaseFifth = resolve; });
  await page.route("**/api/task-ask?*", async (route) => {
    const { question, turns } = route.request().postDataJSON();
    const count = Number(question.split(" ").at(-1)) - 1;
    assert.deepEqual(turns.map((turn) => turn.question), Array.from({ length: count }, (_, i) => "質問 " + (i + 1)));
    if (question === "質問 5") await fifth;
    const answer = question === "質問 7" ? "短い回答" : (question + "への回答\n").repeat(30);
    await route.fulfill({ json: { answer, sources: ["task"] } });
  });
  await page.getByText("送信設定", { exact: true }).click();
  await page.getByRole("combobox", { name: "使用するモデル" }).selectOption("apple");
  await page.getByRole("button", { name: "設定を閉じる" }).click();
  const log = page.getByRole("log", { name: "このタスクの会話" });
  const composer = page.getByRole("textbox", { name: /^(追加の)?質問$/ });
  const send = page.getByRole("button", { name: "送信" });
  const pagePosition = () => page.locator(".inspector-body").evaluate((body) => [window.scrollY, body.scrollTop]);
  const initial = await pagePosition();
  for (let turn = 1; turn <= 8; turn++) {
    await composer.fill("質問 " + turn);
    if ([2, 5, 7].includes(turn)) {
      await log.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    }
    if (turn === 3) {
      await log.evaluate((element) => { element.scrollTop += 150; });
    }
    if (turn === 4) {
      await log.evaluate((element) => {
        element.scrollTop = element.scrollHeight - element.clientHeight - 39;
      });
    }
    await send.click();
    if (turn === 5) {
      await page.getByRole("status").filter({ hasText: "回答を作成中" }).waitFor();
      await log.evaluate((element) => { element.scrollTop = 0; });
      releaseFifth();
    }
    const heading = log.getByRole("heading", { name: "質問 " + turn, exact: true });
    await heading.waitFor();
    await log.locator(".task-ask-answer").nth(turn - 1).waitFor();
    if (turn !== 5 && turn !== 6) {
      const [reply, viewport] = await Promise.all([heading.boundingBox(), log.boundingBox()]);
      assert.ok(reply.y >= viewport.y - 1 && reply.y + reply.height <= viewport.y + viewport.height, `Question ${turn} should be visible`);
    } else {
      assert.equal(await log.evaluate((element) => element.scrollTop), 0);
    }
    assert.deepEqual(await pagePosition(), initial);
    assert.equal(await composer.evaluate((element) => document.activeElement === element), true);
  }
});

for (const engine of ["chromium", "webkit"]) {
  test(`inspector wheel stays inside the drawer in ${engine}`, async (t) => {
    const f = await startDashboard(t, { ai: askSettings(true), engine });
    for (const width of [320, 1440]) {
      const page = await open(f, "#/tasks?task=task-2&pane=ask", {
        viewport: { width, height: 568 },
      });
      await page.addStyleTag({ content: "body { min-height: 2400px; }" });
      await page.evaluate(() => window.scrollTo(0, 100));
      const pageScroll = () => page.evaluate(() => window.scrollY);
      const initial = await pageScroll();
      assert.equal(initial, 100);

      await page.route("**/api/task-ask?*", (route) =>
        route.fulfill({ json: { answer: "回答\n".repeat(100), sources: ["task"] } }));
      const composer = page.getByRole("textbox", { name: /^(追加の)?質問$/ });
      const wheelOn = async (locator, delta) => {
        const box = await locator.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(0, delta);
        await page.waitForTimeout(250);
      };
      await composer.waitFor();
      await wheelOn(composer, 600);
      assert.equal(await pageScroll(), initial, width + "px over composer");

      await page.getByText("送信設定", { exact: true }).click();
      await page.getByRole("combobox", { name: "使用するモデル" }).selectOption("apple");
      await page.getByRole("button", { name: "設定を閉じる" }).click();
      await composer.fill("質問");
      await page.getByRole("button", { name: "送信" }).click();
      const thread = page.getByRole("log", { name: "このタスクの会話" });
      await thread.getByRole("heading", { name: "質問", exact: true }).waitFor();
      await thread.locator(".task-ask-answer").waitFor();

      const end = await thread.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        return element.scrollTop;
      });
      assert.ok(end > 0);
      await wheelOn(thread, 600);
      assert.equal(await pageScroll(), initial, width + "px at thread end");
      await wheelOn(thread, -100);
      assert.ok(await thread.evaluate((element) => element.scrollTop) < end);
      assert.equal(await pageScroll(), initial);

      if (width === 320) {
        await page.getByRole("button", { name: "タスク詳細を閉じる" }).click();
        await page.locator(".inspector").waitFor({ state: "detached" });
        assert.equal(await pageScroll(), initial);
      }
      await page.mouse.move(40, 300);
      await page.mouse.wheel(0, 300);
      await page.waitForTimeout(250);
      assert.ok(await pageScroll() > initial, width + "px over task list");
      await page.close();
    }
  });
}

test("both composers fit the shortened mobile visual viewport", async (t) => {
  const f = await startDashboard(t, { ai: askSettings(true), engine: "webkit" });
  for (const [width, height, visible] of [[320, 568, 294], [390, 844, 410], [844, 390, 192]]) {
    for (const task of [true, false]) {
      const page = await open(f, task ? "#/tasks?task=task-2&pane=ask" : "#/overview", {
        viewport: { width, height }, hasTouch: true, isMobile: true,
      });
      if (!task) await page.getByRole("button", { name: "Ask Vega" }).click();
      const input = page.getByRole("textbox", { name: "質問" });
      await input.fill("進捗について\n明日の作業を教えて\nチームで対応することは？");
      await page.evaluate((height) => {
        Object.defineProperty(visualViewport, "height", { value: height });
        Object.defineProperty(visualViewport, "offsetTop", { value: 5 });
        visualViewport.dispatchEvent(new Event("resize"));
      }, visible);
      const log = page.getByRole("log");
      for (const control of [input, page.getByRole("button", { name: "送信" })]) {
        const box = await control.boundingBox();
        assert.ok(box.height >= 48 && box.y + box.height <= visible + 5,
          JSON.stringify({ width, task, box, visible }));
      }
      const logBox = await log.boundingBox();
      assert.ok(logBox.height >= 48, JSON.stringify({ width, task, logBox }));
      await page.close();
    }
  }
});

test("mobile chats cover the layout viewport and keep settings within reach", async (t) => {
  const f = await startDashboard(t, { ai: askSettings(true), engine: "webkit" });
  const title = "A long title with details available from the task inspector ".repeat(8).trim();
  f.items[1].title = title;
  for (const task of [true, false]) {
    const page = await open(f, task ? "#/tasks?task=task-2&pane=ask" : "#/overview", {
      viewport: { width: 430, height: 932 }, hasTouch: true, isMobile: true,
    });
    if (!task) await page.getByRole("button", { name: "Ask Vega" }).click();
    const log = page.getByRole("log");
    const shell = page.locator(task ? ".inspector" : ".chat-dialog");
    const privacy = shell.getByText(/API 利用料が発生/);
    await log.waitFor();
    const composer = shell.getByRole("textbox", { name: "質問" });
    await composer.fill("進捗について");
    for (const [height, top, event] of [[418, 0, "resize"], [420, 36, "scroll"], [932, 0, "resize"]]) {
      await page.evaluate(([height, offsetTop, event]) => {
        Object.defineProperties(visualViewport, {
          height: { value: height, configurable: true },
          offsetTop: { value: offsetTop, configurable: true },
        });
        visualViewport.dispatchEvent(new Event(event));
      }, [height, top, event]);
      assert.ok(await shell.evaluate((node) =>
        [1, 510, 930].every((y) => node.contains(document.elementFromPoint(190, y)))));
      const picker = shell.getByRole("combobox", { name: "使用するモデル" });
      const modelBox = await picker.boundingBox();
      assert.ok(modelBox.height >= 48 && modelBox.y >= top && modelBox.y + modelBox.height <= top + height);
      assert.ok((await log.boundingBox()).height >= height - 174 - modelBox.height);
      const input = await composer.boundingBox();
      assert.ok(input.y >= top && input.y + input.height <= top + height);
      if (event !== "scroll") continue;
      assert.ok(!(await privacy.isVisible()));
      const settings = shell.getByText("送信設定", { exact: true });
      const trigger = await settings.boundingBox();
      assert.ok(trigger.height >= 48 && trigger.y < input.y + input.height &&
        trigger.y + trigger.height > input.y && trigger.x >= input.x + input.width);
      await settings.click();
      if (task) await shell.getByRole("combobox", { name: "使用するモデル" }).selectOption("configured");
      await privacy.waitFor();
      if (task) {
        await shell.getByRole("combobox", { name: "使用するモデル" }).waitFor();
        const pr = shell.getByRole("checkbox", { name: /関連 PR/ });
        assert.ok(!(await pr.isChecked()));
        await pr.check();
        assert.match(await privacy.innerText(), /関連 PR の本文/);
      }
      await shell.getByRole("button", { name: "設定を閉じる" }).click();
      assert.ok(!(await privacy.isVisible()));
    }
    await composer.fill("最初の行\n次の行\n最後の行");
    assert.ok((await composer.boundingBox()).height >= 72);
    if (task) {
      const heading = shell.getByRole("heading", { name: title });
      const close = shell.getByRole("button", { name: "タスク詳細を閉じる" });
      const titleBox = await heading.boundingBox();
      const closeBox = await close.boundingBox();
      assert.ok(titleBox.x + titleBox.width <= closeBox.x && closeBox.height >= 48);
      await shell.getByRole("radio", { name: "内容" }).click();
      await shell.getByRole("button", { name: "タイトル全文", exact: true }).click();
      await shell.getByText(title, { exact: true }).last().waitFor();
    }
    await page.close();
  }
});

test("task chat settings stay tappable above the keyboard", async (t) => {
  for (const configured of [true, false]) {
    const f = await startDashboard(t, { ai: askSettings(true, configured), engine: "webkit" });
    for (const [width, height, visible, top] of [[320, 568, 294, 5], [375, 667, 300, 0], [375, 667, 340, 0]]) {
      await t.test(`${width}px phone, ${visible}px visible, configured=${configured}`, async () => {
        const page = await open(f, "#/tasks?task=task-2&pane=ask", {
          viewport: { width, height }, hasTouch: true, isMobile: true,
        });
        try {
          const shell = page.locator(".inspector");
          await shell.getByRole("textbox", { name: "質問" }).fill("最初の行\n次の行\n最後の行");
          await page.evaluate(([height, offsetTop]) => {
            Object.defineProperties(visualViewport, {
              height: { value: height },
              offsetTop: { value: offsetTop },
            });
            visualViewport.dispatchEvent(new Event("resize"));
          }, [visible, top]);
          const toggle = shell.locator(".chat-options summary");
          const select = shell.getByRole("combobox", { name: "使用するモデル" });
          await select.waitFor();
          const geometry = await select.evaluate((node) => {
            const rect = node.getBoundingClientRect();
            const tabs = node.closest(".inspector").querySelector(".inspector-tabs");
            const x = rect.left + rect.width / 2;
            const y = rect.top + rect.height / 2;
            const hit = document.elementFromPoint(x, y);
            return {
              x, y, hit: hit?.tagName,
              pickerTop: rect.top,
              tabsBottom: tabs.getBoundingClientRect().bottom,
            };
          });
          assert.equal(geometry.hit, "SELECT", JSON.stringify(geometry));
          assert.ok(geometry.pickerTop >= geometry.tabsBottom, JSON.stringify(geometry));
          await select.evaluate((node) => {
            node.addEventListener("touchstart", (event) => {
              event.preventDefault();
              node.dataset.tapped = "true";
            }, { once: true, passive: false });
          });
          await page.touchscreen.tap(geometry.x, geometry.y);
          assert.equal(await select.getAttribute("data-tapped"), "true");
          const panel = shell.locator(".chat-options > div");
          await toggle.tap();
          await panel.waitFor();
          assert.ok((await panel.boundingBox()).y >= geometry.tabsBottom);
          await shell.getByRole("button", { name: "設定を閉じる" }).tap();
          await panel.waitFor({ state: "hidden" });
          assert.ok(await select.isVisible());
          await toggle.tap();
          await panel.waitFor();
          await toggle.tap();
          await panel.waitFor({ state: "hidden" });
          await shell.getByRole("radio", { name: "内容" }).tap();
        } finally {
          await page.close();
        }
      });
    }
  }
});

test("task content renders safe Markdown with local scrolling", async (t) => {
  const f = await startDashboard(t, {
    ai: {
      settings: async () => ({ ...config("off"), summary: "auto" }),
      generate: async () => ({ text: "## 実際の影響\n\n**要約の強調**" }),
    },
  });
  const wide = "wide column ".repeat(30).trim();
  Object.assign(f.items.find(({ id }) => id === "task-2"), {
    contract: [
      "## 目的", "**重要** と `TaskID`", "- 項目", "> 引用",
      "| 項目 | 説明 |\n| --- | --- |\n| " + wide + " | 表の内容 |",
      "```text\n" + "x".repeat(300) + "\n```",
      "[安全](https://example.com) [危険](javascript:alert%281%29) ![画像](https://example.com/image.png)",
      '<script>throw Error("unsafe")</script>',
    ].join("\n\n"),
  });
  for (const width of [320, 1440]) {
    for (const colorScheme of ["light", "dark"]) {
      const page = await open(f, "#/tasks?task=task-2&pane=content", { viewport: { width, height: 720 }, colorScheme });
      const summary = page.locator(".ai-result");
      await summary.getByRole("heading", { name: "実際の影響" }).first().waitFor();
      assert.equal(await summary.locator("strong").first().textContent(), "要約の強調");
      const body = page.locator(".task-body");
      await body.getByRole("heading", { name: "目的" }).waitFor({ timeout: 5000 });
      assert.equal(await body.locator("strong").textContent(), "重要");
      assert.equal(await body.locator("li").textContent(), "項目");
      assert.equal(await body.locator("blockquote p").textContent(), "引用");
      assert.equal(await body.getByRole("link").getAttribute("href"), "https://example.com");
      assert.equal(await body.locator("script, img").count(), 0);
      assert.equal(await body.locator("table td").last().textContent(), "表の内容");
      for (const scroller of [body.locator("pre"), body.locator("table").locator("..")]) {
        assert.ok(await scroller.evaluate((node) => node.scrollWidth > node.clientWidth && getComputedStyle(node).overflowX === "auto"));
      }
      assert.ok(await body.evaluate((node) => node.scrollWidth <= node.clientWidth));
      await page.close();
    }
  }
});

test("Markdown task lists display one named, disabled checkbox per task", async (t) => {
  const f = await startDashboard(t);
  f.items.find(({ id }) => id === "task-2").contract = [
    "- [x] **Done**\n  - Nested bullet\n  - [ ] Later with `[x]`\n- Plain bullet",
    "3. [x] Ordered task\n\n   More details\n\n4. Plain ordered item",
  ].join("\n\n");
  const page = await open(f, "#/tasks?task=task-2&pane=content");
  const body = page.locator(".task-body");
  await body.getByText("Done", { exact: true }).waitFor();
  assert.doesNotMatch(await body.locator("li").first().innerText(), /\[x\] Done/);
  assert.equal(await body.getByRole("checkbox").count(), 3);
  for (const [name, checked] of [["Done", true], ["Later with [x]", false], ["Ordered task", true]]) {
    const checkbox = body.getByRole("checkbox", { name, exact: true });
    assert.equal(await checkbox.count(), 1);
    assert.equal(await checkbox.isChecked(), checked);
    assert.ok(await checkbox.isDisabled());
    assert.equal(await checkbox.evaluate((node) => getComputedStyle(node.closest("li")).listStyleType), "none");
  }
  for (const [label, marker] of [["Nested bullet", "disc"], ["Plain bullet", "disc"], ["Plain ordered item", "decimal"]]) {
    assert.equal(await body.getByText(label, { exact: true }).evaluate((node) =>
      getComputedStyle(node.closest("li")).listStyleType), marker);
  }
  assert.equal(await body.locator("ol").getAttribute("start"), "3");
  assert.equal(await body.locator("code").textContent(), "[x]");
});

test("task chat sends long multilingual prompts and renders safe Markdown", async (t) => {
  const f = await startDashboard(t, { ai: askSettings(true), engine: "webkit" });
  const page = await open(f, "#/tasks?task=task-2&pane=ask");
  const messages = [];
  await page.route("**/api/task-ask?*", async (route) => {
    messages.push(route.request().postDataJSON());
    await route.fulfill({ json: {
      answer: "## Résultat\n\n**回答** [bad](javascript:alert(1)) ![img](https://invalid.test/image)",
      sources: [],
    } });
  });
  const picker = page.getByRole("combobox", { name: "使用するモデル" });
  assert.equal(await picker.inputValue(), "apple");
  await picker.selectOption("configured");
  await page.reload();
  await picker.waitFor();
  assert.equal(await picker.inputValue(), "configured");
  await page.getByText("送信設定", { exact: true }).click();
  await page.getByRole("checkbox", { name: "タスクの情報と作業履歴を含める" }).uncheck();
  await page.getByRole("button", { name: "設定を閉じる" }).click();
  const question = "const code = '日本語';\n".repeat(600) + "Explain in French Markdown.";
  await page.getByRole("textbox", { name: "質問" }).fill(question);
  await page.getByRole("button", { name: "送信" }).click();
  await page.getByRole("heading", { name: "Résultat" }).waitFor();
  assert.equal(messages[0].question, question);
  assert.equal(messages[0].engine, "configured");
  assert.equal(messages[0].includeReference, false);
  assert.equal(messages[0].includePr, false);
  assert.equal(await page.locator(".task-ask-answer img, .task-ask-answer a[href^='javascript:']").count(), 0);
  await page.goto(new URL("#/overview", page.url()).href);
  await page.getByRole("button", { name: "Ask Vega" }).click();
  assert.equal(await page.getByRole("dialog", { name: "Ask Vega" })
    .getByRole("combobox", { name: "使用するモデル" }).inputValue(), "apple");
});

test("both chats render Japanese Markdown bold without changing the text", async (t) => {
  const f = await startDashboard(t, { ai: askSettings(true), engine: "webkit" });
  const adjacent = "**完了（done）**、**未完了**が残っています。";
  const answer = "一言でいうと、**「品質は良好」**な状態です。これは**「品質」**です。うち、**137件（約8割）が滞留（stale）**しています。 レビュー**（初回）**は **standard** 今は**良好！**です。今は**完了。**です。回復率は**９５％**です。次は**：注意**です。今は**！？要確認**です。今は**どうする？**です。 **太字**。 **成功**、次へ **良好**！ 「**品質**」を確認。うち、**137件**です。 `これは**「コード」**です` これは\\*\\*「リテラル」\\*\\*です。 変更前は~~10件（暫定）~~、**確定値**は12件です。 *（注）*、**重要**です。 _補足_、**重要**です。 [参照](https://example.com/)";
  const expected = "一言でいうと、「品質は良好」な状態です。これは「品質」です。うち、137件（約8割）が滞留（stale）しています。 レビュー（初回）は standard 今は良好！です。今は完了。です。回復率は９５％です。次は：注意です。今は！？要確認です。今はどうする？です。 太字。 成功、次へ 良好！ 「品質」を確認。うち、137件です。 これは**「コード」**です これは**「リテラル」**です。 変更前は10件（暫定）、確定値は12件です。 （注）、重要です。 補足、重要です。 参照";
  const original = f.server.listeners("request")[0];
  let stream;
  let replyText;
  f.server.removeListener("request", original);
  f.server.on("request", (req, res) => {
    if (req.method !== "POST" || !/^\/api\/(task-)?ask\?/.test(req.url)) {
      original(req, res);
      return;
    }
    req.resume();
    stream = res;
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.write(JSON.stringify({ type: "delta", text: replyText }) + "\n");
  });
  t.after(() => stream?.end());
  for (const task of [true, false]) {
    replyText = adjacent;
    const page = await open(f, task ? "#/tasks?task=task-2&pane=ask" : "#/overview");
    if (!task) await page.getByRole("button", { name: "Ask Vega" }).click();
    await page.getByRole("textbox", { name: "質問" }).fill("**「質問」**です");
    await page.getByRole("button", { name: "送信" }).click();
    const reply = page.locator(".task-ask-answer");
    await reply.waitFor();
    const pendingHeight = await reply.evaluate((node) => node.getBoundingClientRect().height);
    const paragraphHeight = await reply.locator("p").evaluate((node) => node.getBoundingClientRect().height);
    const lineHeight = await reply.locator("p").evaluate((node) => parseFloat(getComputedStyle(node).lineHeight));
    const adjacentBold = await reply.locator("strong").allTextContents();
    stream.end(JSON.stringify({ type: "done", sources: [], prUnavailable: false }) + "\n");
    await page.locator(".chat-copy button").waitFor();
    assert.deepEqual(adjacentBold, ["完了（done）", "未完了"]);
    assert.deepEqual(await reply.locator("strong").allTextContents(), adjacentBold);
    assert.equal(await reply.textContent(), "完了（done）、未完了が残っています。");
    assert.ok(Math.abs(paragraphHeight - lineHeight) < 1);
    assert.equal(pendingHeight, paragraphHeight);
    assert.equal(await reply.evaluate((node) => node.getBoundingClientRect().height), pendingHeight);
    replyText = answer;
    await page.getByRole("textbox", { name: "質問" }).fill("**「質問」**です");
    await page.getByRole("button", { name: "送信" }).click();
    const nextReply = reply.nth(1);
    await nextReply.waitFor();
    assert.deepEqual(await nextReply.locator("strong").allTextContents(),
      ["「品質は良好」", "「品質」", "137件（約8割）が滞留（stale）", "（初回）", "standard",
        "良好！", "完了。", "９５％", "：注意", "！？要確認", "どうする？", "太字", "成功", "良好", "品質", "137件", "確定値", "重要", "重要"]);
    assert.deepEqual(await nextReply.locator("em").allTextContents(), ["（注）", "補足"]);
    assert.equal(await nextReply.locator("del").textContent(), "10件（暫定）");
    assert.equal(await nextReply.getByRole("link", { name: "参照" }).getAttribute("href"), "https://example.com/");
    assert.equal(await nextReply.textContent(), expected);
    assert.equal(await nextReply.locator("code").textContent(), "これは**「コード」**です");
    stream.end(JSON.stringify({ type: "done", sources: [], prUnavailable: false }) + "\n");
    await page.locator(".chat-copy button").nth(1).waitFor();
    assert.equal(await nextReply.textContent(), expected);
    assert.equal(await page.locator(".chat-question").nth(1).textContent(), "**「質問」**です");
    await page.close();
  }
});

test("a merged PR without a task shows merge facts and CI independently", async (t) => {
  const f = await startDashboard(t);
  const mergedAt = new Date(f.now - 120_000).toISOString();
  const createdAt = new Date(f.now - 3_720_000).toISOString();
  f.prs.push({ number: 999, title: "PR without a task", createdAt, mergedAt, mergeCommit: { oid: "pr-only" } });
  f.runs.push({ workflowName: "CI", headSha: "pr-only", status: "completed", conclusion: "failure", createdAt: mergedAt, updatedAt: mergedAt });
  const page = await open(f, "#/tasks?view=merged");
  await page.getByRole("button", { name: /PR without a task/ }).click();
  const pane = page.getByRole("complementary", { name: "タスク詳細" });
  const status = pane.locator(".priority-context");
  await status.getByText("マージ済み", { exact: true }).waitFor();
  await status.getByText("マージ後 CI 失敗", { exact: true }).waitFor();
  assert.match(await pane.locator(".fact-list").innerText(), /PR 所要時間\s+1 時間[\s\S]*マージ日時/);
  assert.equal(await pane.getByRole("region", { name: "工程別の所要時間" }).count(), 0);
  assert.equal(await pane.getByText("レビュー差し戻し", { exact: true }).count(), 0);
  assert.equal(await pane.getByRole("region", { name: "作業履歴" }).count(), 0);
});
