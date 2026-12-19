import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compileStyle, parse } from "vue/compiler-sfc";
import { avatarBubble, BOT_AVATAR_COLORS } from "../shared/employee-avatars";

test("quotes sit on one line above the bubble, and chat drafts grow to a scrollable cap", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-chat-quote-"));
  try {
    const [component, global] = await Promise.all([readFile("web/src/ChatMessage.vue", "utf8"), readFile("web/src/style.css", "utf8")]);
    // The quote and bubble are siblings, with an optional task-reference row in between.
    const nodes = parse(component).descriptor.template!.ast!.children as any[];
    const css = (node: any) => node.props?.find((p: any) => p.name === "class")?.value?.content;
    const find = (list: any[], name: string): any => list.find(n => css(n) === name)
      || list.map(n => find(n.children || [], name)).find(Boolean);
    const children = find(nodes, "chat-content").children.filter((n: any) => n.type === 1);
    const quote = children.findIndex((n: any) => css(n) === "chat-quote");
    const bubble = children.findIndex((n: any) => css(n) === "chat-bubble");
    assert(quote >= 0 && bubble > quote && children.slice(quote + 1, bubble).every((n: any) => css(n) === "chat-task-refs"));

    const source = component.match(/<style scoped>([\s\S]*?)<\/style>/)![1];
    const style = compileStyle({ source, filename: "ChatMessage.vue", id: "data-v-quote", scoped: true });
    assert.deepEqual(style.errors, []);
    const colors = BOT_AVATAR_COLORS.map(({ id }) => avatarBubble(`bot:round:${id}`).fill);
    const file = join(dir, "quote.html");
    await writeFile(file, `<!doctype html><meta charset="utf-8"><style>${global}\n${style.code}</style>
      <div id="fixture" style="background:var(--surface)"></div><pre id="result"></pre><script>
        const fixture = document.querySelector('#fixture'), results = [];
        const colors = ${JSON.stringify(colors)};
        const quoteText = '需要核对发布环境与灰度配置，确认后再继续。'.repeat(20) + 'https://example.test/' + 'long-url-'.repeat(40);
        const answer = '后端合并到 dev 分支里，我写错了';
        const longAnswer = '请根据这次发布清单核对灰度范围与回滚方案，确认每个步骤都已经完成。'.repeat(8);
        const rgb = (base, overlay) => {
          const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
          const ctx = canvas.getContext('2d'); ctx.fillStyle = base; ctx.fillRect(0, 0, 1, 1);
          ctx.fillStyle = overlay; ctx.fillRect(0, 0, 1, 1);
          return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
        };
        const luminance = rgb => rgb.map(v => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }).reduce((n, v, i) => n + v * [.2126, .7152, .0722][i], 0);
        for (const width of [140, 320, 390, 800]) for (const kind of ['tiny', 'short', 'long', 'assistant', 'tinyquote']) {
          fixture.style.width = width + 'px';
          const mine = kind !== 'assistant';
          fixture.innerHTML = '<article data-v-quote class="chat-message ' + (mine ? 'user' : 'assistant') + '">' +
            (mine ? '' : '<span data-v-quote class="chat-avatar"></span>') +
            '<div data-v-quote class="chat-content">' +
            '<button data-v-quote type="button" class="chat-quote"><strong data-v-quote>情报开发</strong><span data-v-quote></span></button>' +
            '<div data-v-quote class="chat-bubble' + (mine ? ' tinted' : '') + '"><div data-v-quote class="message-text"></div></div></div></article>';
          const bubble = fixture.querySelector('.chat-bubble'), quote = fixture.querySelector('.chat-quote'), span = quote.querySelector('span');
          span.textContent = kind === 'tinyquote' ? '已完成' : quoteText;
          fixture.querySelector('.message-text').textContent = kind === 'tiny' || kind === 'tinyquote' ? '好' : kind === 'long' ? longAnswer : answer;
          if (mine) { bubble.style.background = colors[0]; bubble.style.color = '#fff'; }
          const box = bubble.getBoundingClientRect(), preview = quote.getBoundingClientRect(), text = span.getBoundingClientRect(), row = fixture.getBoundingClientRect();
          quote.remove();
          const plain = bubble.getBoundingClientRect();
          results.push({ width, kind, textHeight: text.height,
            above: preview.bottom <= box.top,
            aligned: Math.abs((mine ? preview.right : preview.left) - (mine ? box.right : box.left)) < 1,
            sameBubble: Math.abs(plain.width - box.width) < 1 && Math.abs(plain.height - box.height) < 1,
            contained: preview.left >= row.left - 1 && preview.right <= row.right + 1 && text.left >= preview.left && text.right <= preview.right });
        }
        fixture.style.width = '320px';
        fixture.innerHTML = '<div class="composer"><textarea class="chat-draft" rows="1"></textarea></div>';
        const draft = fixture.querySelector('textarea');
        const empty = draft.getBoundingClientRect().height;
        draft.value = '一段需要换行的消息，'.repeat(5);
        const wrapped = draft.getBoundingClientRect().height;
        draft.value = '输入很多行。\\n'.repeat(80);
        const long = draft.getBoundingClientRect().height, scrollable = draft.scrollHeight > draft.clientHeight;
        draft.value = '';
        results.push({ empty, wrapped, long, scrollable, reset: draft.getBoundingClientRect().height, cap: Math.min(200, innerHeight * .3) });
        for (const color of colors) {
          fixture.innerHTML = '<article data-v-quote class="chat-message user"><div data-v-quote class="chat-content"><button data-v-quote class="chat-quote"><strong data-v-quote>引用</strong><span data-v-quote>引用内容</span></button><div data-v-quote class="chat-bubble tinted"><div class="message-text">回复</div></div></div></article>';
          const bubble = fixture.querySelector('.chat-bubble'), quote = fixture.querySelector('.chat-quote');
          bubble.style.background = color; bubble.style.color = '#fff';
          const bg = getComputedStyle(fixture).backgroundColor, style = getComputedStyle(quote);
          const quoteBg = rgb(bg, style.backgroundColor), ink = rgb('rgb(' + quoteBg.join(',') + ')', style.color);
          const a = luminance(ink), b = luminance(quoteBg);
          results.push({ color, contrast: (Math.max(a,b) + .05) / (Math.min(a,b) + .05) });
        }
        document.querySelector('#result').textContent = JSON.stringify(results);
      </script>`);
    const output = execFileSync(process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", ["--headless=new", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-gpu", "--user-data-dir=" + join(dir, "profile"), "--dump-dom", pathToFileURL(file).href], { encoding: "utf8", timeout: 20000, windowsHide: true });
    const results = JSON.parse(output.match(/<pre id="result">([\s\S]*?)<\/pre>/)![1]);
    for (const row of results.filter((item: any) => item.width)) {
      assert(row.contained && row.above && row.aligned && row.sameBubble, JSON.stringify(row));
      assert(row.textHeight <= 19, "preview must stay on one line: " + JSON.stringify(row));
    }
    const draft = results.find((item: any) => item.scrollable);
    assert(draft && draft.wrapped > draft.empty && draft.long > draft.wrapped && draft.long <= draft.cap + 1 && draft.reset === draft.empty, JSON.stringify(results));
    for (const row of results.filter((item: any) => item.color)) assert(row.contrast >= 4.5, "quoted text needs readable contrast: " + JSON.stringify(row));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("continued chat message floating header stays unclipped and above bubble text", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-chat-continued-"));
  try {
    const [component, global] = await Promise.all([readFile("web/src/ChatMessage.vue", "utf8"), readFile("web/src/style.css", "utf8")]);
    const source = component.match(/<style scoped>([\s\S]*?)<\/style>/)![1];
    const style = compileStyle({ source, filename: "ChatMessage.vue", id: "data-v-cont", scoped: true });
    assert.deepEqual(style.errors, []);
    const file = join(dir, "continued.html");
    await writeFile(file, `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>${global}\n${style.code}\nbody{margin:0;padding:36px 24px;background:var(--surface);width:480px}</style>
      <div id="fixture"></div><pre id="result" style="display:none"></pre><script>
        const fixture = document.querySelector('#fixture');
        fixture.innerHTML =
          '<article data-v-cont class="chat-message assistant pos-first">' +
            '<span data-v-cont class="chat-avatar">情</span>' +
            '<div data-v-cont class="chat-content">' +
              '<div data-v-cont class="chat-heading"><strong data-v-cont>情报开发测试</strong><time data-v-cont>09:53</time></div>' +
              '<div data-v-cont class="chat-bubble"><div data-v-cont class="message-text">6. 输出验收报告（改动文件、i18n 键、截图与颜色/点击证据、遗留限制、交付分支名）</div></div>' +
            '</div>' +
          '</article>' +
          '<article data-v-cont id="continued-msg" class="chat-message assistant continued pos-last" tabindex="-1">' +
            '<span data-v-cont class="chat-avatar spacer"></span>' +
            '<div data-v-cont class="chat-content">' +
              '<div data-v-cont id="continued-heading" class="chat-heading">' +
                '<time data-v-cont>09:54</time>' +
                '<button data-v-cont type="button" class="chat-reply"><span data-v-cont class="reply-label">复制</span></button>' +
                '<button data-v-cont type="button" class="chat-reply"><span data-v-cont class="reply-label">回复</span></button>' +
                '<button data-v-cont type="button" class="chat-reply"><span data-v-cont class="reply-label">记住</span></button>' +
              '</div>' +
              '<div data-v-cont class="chat-bubble"><div data-v-cont id="continued-first-line" class="message-text"><strong>需要处理</strong><br>任务大纲仍有未完成要求，是否接受现有成果并放弃这些要求？拒绝后继续原任务。</div></div>' +
            '</div>' +
          '</article>';
        const contMsg = document.querySelector('#continued-msg');
        const contHeading = document.querySelector('#continued-heading');
        const contPrevLine = document.querySelector('.pos-first .message-text');
        const contStrong = document.querySelector('#continued-first-line strong');
        contHeading.querySelector('button').focus();
        requestAnimationFrame(() => {
          for (const anim of document.getAnimations?.() || []) {
            try { anim.finish(); } catch {}
          }
          const msgStyle = getComputedStyle(contMsg);
          const hRect = contHeading.getBoundingClientRect();
          const pRect = contPrevLine.getBoundingClientRect();
          const sRect = contStrong.getBoundingClientRect();
          const topHit = document.elementFromPoint(hRect.left + hRect.width * 0.5, hRect.top + 3);
          const botHit = document.elementFromPoint(hRect.left + hRect.width * 0.5, hRect.bottom - 3);
          document.querySelector('#result').textContent = JSON.stringify({
            contentVisibility: msgStyle.contentVisibility,
            headingOpacity: parseFloat(getComputedStyle(contHeading).opacity),
            headingHeight: hRect.height,
            headingTop: hRect.top,
            headingBottom: hRect.bottom,
            prevTextBottom: pRect.bottom,
            firstLineTop: sRect.top,
            topHitInsideHeading: !!topHit && contHeading.contains(topHit),
            botHitInsideHeading: !!botHit && contHeading.contains(botHit),
          });
        });
      </script></html>`);
    const shotArgs = process.env.VEGA_CONTINUED_SHOT ? ["--window-size=900,360", "--screenshot=" + process.env.VEGA_CONTINUED_SHOT] : ["--window-size=900,360"];
    const output = execFileSync(
      process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe",
      ["--headless=new", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-gpu", "--virtual-time-budget=2000", ...shotArgs, "--user-data-dir=" + join(dir, "profile"), "--dump-dom", pathToFileURL(file).href],
      { encoding: "utf8", timeout: 20000, windowsHide: true },
    );
    const res = JSON.parse(output.match(/<pre id="result"[^>]*>([\s\S]*?)<\/pre>/)![1]);
    assert.equal(res.contentVisibility, "visible", "chat-message must not enable content-visibility:auto paint clipping");
    assert(res.headingOpacity >= 0.99 && res.headingHeight >= 20, "continued floating heading is full height & visible: " + JSON.stringify(res));
    assert(res.headingBottom <= res.firstLineTop + 1, "continued floating heading does not overlap bubble first-line text: " + JSON.stringify(res));
    assert(res.topHitInsideHeading && res.botHitInsideHeading, "continued floating heading is fully unclipped and clickable from top to bottom: " + JSON.stringify(res));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
