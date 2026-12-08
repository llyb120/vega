import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compileStyle, parse } from "vue/compiler-sfc";

test("ChatMessage.vue places <time> at the right edge for .user headings while keeping assistant headings unchanged", async () => {
  const component = await readFile("web/src/ChatMessage.vue", "utf8");
  const { descriptor, errors } = parse(component, { filename: "ChatMessage.vue" });
  assert.deepEqual(errors, []);
  assert(descriptor.template, "ChatMessage.vue must have a <template>");
  assert.equal(descriptor.styles.length, 1, "ChatMessage.vue must have a scoped <style>");

  const headingTemplate = descriptor.template.content.match(/<div class="chat-heading">([\s\S]*?)<\/div>/)?.[1] || "";
  assert(headingTemplate, "ChatMessage.vue must render .chat-heading");
  const timePos = headingTemplate.indexOf("<time ");
  const firstReplyPos = headingTemplate.indexOf('class="chat-reply"');
  assert(timePos >= 0 && firstReplyPos > timePos, "DOM order keeps <time> before .chat-reply buttons for assistant messages");

  const compiled = compileStyle({
    source: descriptor.styles[0].content,
    filename: "ChatMessage.vue",
    id: "data-v-chat-time",
    scoped: true,
  });
  assert.deepEqual(compiled.errors, []);

  // Right-aligned user headings move <time> to the far right edge via flex order without affecting assistant rows.
  assert.match(compiled.code, /\.user\s+\.chat-heading\s+time\[data-v-chat-time\]\s*\{[^}]*order:\s*1\b/);
  assert.doesNotMatch(compiled.code, /(?:^|\})\s*\.chat-heading\s+time\[data-v-chat-time\]\s*\{[^}]*order:/);
  assert.match(compiled.code, /\.chat-heading\s+time\[data-v-chat-time\]\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(compiled.code, /\.user\s+\.chat-heading\[data-v-chat-time\]\s*\{[^}]*justify-content:\s*flex-end/);
  // Stacked continued user bubbles allow their floating hover pill to expand leftward past short bubbles.
  assert.match(
    compiled.code,
    /\.chat-message\.user\.continued\s+\.chat-heading\[data-v-chat-time\]\s*\{[^}]*left:\s*auto[^}]*right:\s*8px[^}]*max-width:\s*none/,
  );
});

test("ChatMessage.vue user timestamp alignment, hover stability, continued pill, and mobile/touch layout", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-chat-time-"));
  try {
    const [component, globalCss] = await Promise.all([
      readFile("web/src/ChatMessage.vue", "utf8"),
      readFile("web/src/style.css", "utf8"),
    ]);
    const rawCss = component.match(/<style scoped>([\s\S]*?)<\/style>/)![1];

    const runCase = async (windowSize: string, widths: number[], touch: boolean) => {
      const cssSource = touch ? rawCss.replace("@media (hover: none)", "@media all") : rawCss;
      const style = compileStyle({ source: cssSource, filename: "ChatMessage.vue", id: "data-v-time", scoped: true });
      assert.deepEqual(style.errors, []);
      const file = join(dir, `time-${windowSize.replace(",", "x")}-${touch ? "touch" : "mouse"}.html`);
      await writeFile(
        file,
        `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>${globalCss}\n${style.code}\nbody{margin:0;padding:12px;background:var(--surface);overflow:auto;height:auto}</style>
          <div id="fixture"></div><pre id="result"></pre><script>
            const fixture = document.querySelector('#fixture'), rows = [];
            for (const width of ${JSON.stringify(widths)}) {
              fixture.style.width = width + 'px';
              for (const scenario of ['user-short', 'user-long', 'user-date', 'user-authored', 'user-continued-short', 'user-continued-long', 'assistant-short', 'assistant-continued']) {
                const isUser = scenario.startsWith('user');
                const isCont = scenario.includes('continued');
                const isAuth = scenario.includes('authored');
                const timeText = scenario === 'user-date' ? '12月28日 10:23' : '10:23';
                const bodyText = scenario.includes('long') ? '这是一条较长的测试消息，用来验证气泡宽度大于标题行时时间戳依然贴齐右侧。'.repeat(2) : '好';
                fixture.innerHTML =
                  '<article data-v-time class="chat-message ' + (isUser ? 'user' : 'assistant') + (isCont ? ' continued' : '') + (isAuth ? ' authored' : '') + '">' +
                    (!isUser ? '<span data-v-time class="chat-avatar">A</span>' : '') +
                    '<div data-v-time class="chat-content">' +
                      '<div data-v-time class="chat-heading">' +
                        (!isUser && !isCont ? '<strong data-v-time>小助手</strong>' : '') +
                        '<time data-v-time>' + timeText + '</time>' +
                        '<button data-v-time type="button" class="chat-reply"><svg class="icon-svg" width="13" height="13"></svg><span data-v-time class="reply-label">复制</span></button>' +
                        (isUser ? '<button data-v-time type="button" class="chat-reply"><svg class="icon-svg" width="13" height="13"></svg><span data-v-time class="reply-label">重新编辑</span></button>' : '') +
                        '<button data-v-time type="button" class="chat-reply"><svg class="icon-svg" width="13" height="13"></svg><span data-v-time class="reply-label">引用</span></button>' +
                      '</div>' +
                      '<div data-v-time class="chat-bubble"><div class="message-text">' + bodyText + '</div></div>' +
                    '</div>' +
                    (isUser && isAuth ? '<span data-v-time class="chat-avatar">我</span>' : '') +
                  '</article>';
                const heading = fixture.querySelector('.chat-heading');
                const time = fixture.querySelector('time');
                const bubble = fixture.querySelector('.chat-bubble');
                const btns = [...fixture.querySelectorAll('.chat-reply')];
                const beforeFocus = time.getBoundingClientRect();
                btns[0].focus();
                const onFocus = time.getBoundingClientRect();
                btns[0].querySelector('.reply-label').textContent = '已复制';
                btns[0].classList.add('done');
                const onCopied = time.getBoundingClientRect();
                btns[0].querySelector('.reply-label').textContent = '复制';
                btns[0].classList.remove('done');
                const hr = heading.getBoundingClientRect(), tr = time.getBoundingClientRect(), br = bubble.getBoundingClientRect(), fr = fixture.getBoundingClientRect();
                const btnRects = btns.map(b => b.getBoundingClientRect());
                rows.push({
                  width, touch: ${touch}, scenario, isUser, isCont,
                  docOverflow: document.documentElement.scrollWidth > innerWidth,
                  timeHeight: tr.height,
                  timeRight: tr.right, timeLeft: tr.left,
                  bubbleRight: br.right,
                  headingLeft: hr.left, headingRight: hr.right, headingWidth: hr.width,
                  fixtureLeft: fr.left, fixtureRight: fr.right,
                  focusShift: Math.abs(onFocus.left - beforeFocus.left),
                  copiedShift: Math.abs(onCopied.left - beforeFocus.left),
                  maxBtnRight: Math.max(...btnRects.map(r => r.right)),
                  minBtnLeft: Math.min(...btnRects.map(r => r.left)),
                  btnsOrderedLTR: btnRects.every((r, i) => i === 0 || r.left >= btnRects[i - 1].right - 0.5),
                });
              }
            }
            document.querySelector('#result').textContent = JSON.stringify(rows);
          </script></html>`,
      );
      const output = execFileSync(
        process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe",
        ["--headless=new", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-gpu", `--window-size=${windowSize}`, "--user-data-dir=" + join(dir, `profile-${windowSize}-${touch}`), "--dump-dom", pathToFileURL(file).href],
        { encoding: "utf8", timeout: 20000, windowsHide: true },
      );
      return JSON.parse(output.match(/<pre id="result">([\s\S]*?)<\/pre>/)![1]);
    };

    const allRows = [
      ...(await runCase("900,800", [800], false)),
      ...(await runCase("500,800", [351, 296], true)),
      ...(await runCase("500,800", [351, 296], false)),
    ];

    for (const row of allRows) {
      assert.equal(row.docOverflow, false, "no horizontal page overflow: " + JSON.stringify(row));
      assert(row.timeHeight <= 20, "timestamp stays on a single line: " + JSON.stringify(row));
      assert.equal(row.btnsOrderedLTR, true, "action buttons keep natural LTR order: " + JSON.stringify(row));
      assert(row.focusShift < 0.5, "timestamp does not jump on hover/focus-within: " + JSON.stringify(row));
      if (row.isUser) {
        assert(row.copiedShift < 0.5, "user timestamp stays stationary when 复制 changes to 已复制: " + JSON.stringify(row));
        assert(row.timeLeft >= row.maxBtnRight - 0.5, "user action buttons sit to the left of <time>: " + JSON.stringify(row));
        assert(row.headingLeft >= row.fixtureLeft - 0.5 && row.headingRight <= row.fixtureRight + 0.5, "user heading stays inside container: " + JSON.stringify(row));
        if (row.isCont) {
          assert(row.timeRight <= row.headingRight + 0.5 && row.headingRight <= row.bubbleRight, "continued user pill pins <time> inside right end: " + JSON.stringify(row));
          assert(row.headingWidth > 120, "continued user pill is not clamped to short bubble width: " + JSON.stringify(row));
        } else {
          assert(Math.abs(row.timeRight - row.bubbleRight) < 1, "user <time> aligns flush with bubble right edge: " + JSON.stringify(row));
        }
      } else {
        assert(row.timeRight <= row.minBtnLeft + 0.5, "assistant <time> stays to the left of action buttons: " + JSON.stringify(row));
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
