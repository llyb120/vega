import test from "node:test";
import assert from "node:assert/strict";
import { opaqueHasStickerText, StickerProjection, stickerTurnHint, stickerTurnKey } from "../server/core/sticker-proposal";

import { STICKER_KINDS } from "../shared/employee-stickers";

const key = stickerTurnKey("session", "alice", 7);
const mark = `[[rx:${key}:cheer]]`;
const parse = (parts: string[]) => {
  const stream = new StickerProjection(key);
  const result = parts.map(x => stream.push(x)).join("");
  const {tail, kind} = stream.finish();
  return [result + tail, kind];
};

test("every split of native text deltas produces the same visible message and semantic proposal", () => {
  for (const suffix of ["", "\n", "\r\n", "\r"]) {
    const text = "这段完全没有关键词。\r\n第二段🙂".repeat(5);
    const raw = text + "\r\n" + mark + suffix;
    for (let i = 0; i <= raw.length; i++) assert.deepEqual(parse([raw.slice(0,i), raw.slice(i)]), [text, "cheer"]);
    assert.deepEqual(parse([...raw]), [text, "cheer"]);
  }
  const stream = new StickerProjection(key);
  assert.equal(stream.push("首段早到"), "首段早到");
  assert.equal(stream.push("\n第二段"), "\n第二段");
  assert.equal(stream.push("\n[[r"), "");
  assert.equal(stream.push(mark.slice(3)), "");
  assert.equal(stream.finish().kind, "cheer");
});

test("all 20 kinds are visible in one prompt and select only a terminal key-matched frame", () => {
  const hint = stickerTurnHint(key);
  assert.equal(STICKER_KINDS.length, 20);
  assert.equal(hint.match(/\[\[rx:/g)?.length, 1, "one scoped example instead of twenty repeated frames");
  for (const kind of STICKER_KINDS) {
    assert(hint.includes(kind), kind);
    const raw = `正常回复\n[[rx:${key}:${kind}]]`;
    for (let i = 0; i <= raw.length; i++) assert.deepEqual(parse([raw.slice(0,i),raw.slice(i)]), ["正常回复", kind]);
  }
});
test("ordinary content, punctuation, Markdown and whitespace round-trip untouched", () => {
  for (const s of ["", "[", "普通回复", "ad[", "a\r\nb\r", "\n\n", "[[ordinary]]", "\n\n正文\n\n", "中文 [[ 和普通形容词", "a\rb\n", "x\n[foo](url)"]) {
    assert.deepEqual(parse([...s]), [s, undefined]);
  }
});

test("no control text leaks and malformed, repeated, wrong-turn, nonterminal and quoted frames fail closed", () => {
  for (const s of [mark, "a\n[[rx:", "a\n" + mark.slice(0,-1), "a\n[[rx:"+"Z".repeat(1000)+"]]", "a\n[[rx:"+key+":dance]]",
    "a\n[[rx:"+stickerTurnKey("other","alice",7)+":thanks]]", "a\n"+mark+"\n"+mark, "a\n"+mark+"\ncontinued",
    "a\n"+mark+" extra", "quote: "+mark, "> quote\n"+mark, "> "+mark,
    "a\n```js\n"+mark+"\n```", "a\n~~~\n"+mark, "a\n    "+mark, "a\n "+mark, "x "+mark+"\n"+mark,
  ]) {
    const [visible,kind] = parse([...s]);
    assert(!visible?.includes("[[rx:"), s);
    assert.equal(kind, undefined, s);
  }
  assert.deepEqual(parse(["h\n"+mark+"\ntail"]), ["h\ntail", undefined]);
  assert.deepEqual(parse(["说明 [[rx: 举例，下半句必须保留。"]), ["说明  举例，下半句必须保留。", undefined]);
  assert.deepEqual(parse(["说明 [[rx:1234:xx往下看"]), ["说明 往下看", undefined]);
  assert.notEqual(key, stickerTurnKey("session","alice",8));
  assert.notEqual(key, stickerTurnKey("session","bob",7));
  assert.equal(key, stickerTurnKey("session","alice",7));
});

test("multi-bubble divider [[bubble:key]] splits 2–3 casual segments across arbitrary delta boundaries and composes with stickers", () => {
  const bMark = `[[bubble:${key}]]`;
  const parseFull = (parts: string[]) => {
    const stream = new StickerProjection(key);
    const result = parts.map((x) => stream.push(x)).join("");
    const { tail, kind, bubbles } = stream.finish();
    return { text: result + tail, kind, bubbles };
  };

  const hint = stickerTurnHint(key);
  assert.equal(hint.match(/\[\[bubble:/g)?.length, 1);
  assert.equal(hint.match(/\[\[rx:/g)?.length, 1);

  for (const nl of ["\n", "\r\n", "\r"]) {
    const raw2 = `辛苦啦……${nl}${bMark}${nl}今天又忙了一整天？${nl}${mark}`;
    for (let i = 0; i <= raw2.length; i++) {
      assert.deepEqual(parseFull([raw2.slice(0, i), raw2.slice(i)]), {
        text: `辛苦啦……${nl}今天又忙了一整天？`,
        kind: "cheer",
        bubbles: ["辛苦啦……", "今天又忙了一整天？"],
      });
    }
    assert.deepEqual(parseFull([...raw2]), {
      text: `辛苦啦……${nl}今天又忙了一整天？`,
      kind: "cheer",
      bubbles: ["辛苦啦……", "今天又忙了一整天？"],
    });

    const raw3 = `真的假的？！${nl}${bMark}${nl}太可以了你${nl}${bMark}${nl}今晚必须加鸡腿`;
    for (let i = 0; i <= raw3.length; i += 3) {
      assert.deepEqual(parseFull([raw3.slice(0, i), raw3.slice(i)]), {
        text: `真的假的？！${nl}太可以了你${nl}今晚必须加鸡腿`,
        kind: undefined,
        bubbles: ["真的假的？！", "太可以了你", "今晚必须加鸡腿"],
      });
    }
  }
});

test("malformed, wrong-key, excessive (>3), empty, fenced, heading, list or long bubble markers strip control lines without creating broken bubbles", () => {
  const bMark = `[[bubble:${key}]]`;
  const wrongBubble = `[[bubble:${stickerTurnKey("other", "alice", 7)}]]`;
  const run = (raw: string) => {
    const stream = new StickerProjection(key);
    const out = [...raw].map((ch) => stream.push(ch)).join("");
    const { tail, kind, bubbles } = stream.finish();
    return { text: out + tail, kind, bubbles };
  };

  for (const sample of [
    bMark,
    `${bMark}\n后半句`,
    `前半句\n${bMark}`,
    `前半句\n${bMark}\n\n${bMark}\n后半句`,
    `一\n${bMark}\n二\n${bMark}\n三\n${bMark}\n四`,
    `前半句\n${wrongBubble}\n后半句`,
    `前半句\n${bMark} 同行尾巴\n后半句`,
    ` inline ${bMark}\n后半句`,
    `> 引用\n${bMark}\n后半句`,
    "说明\n```txt\n" + bMark + "\n```\n后半句",
    `# 标题不能拆成闲聊气泡\n${bMark}\n第二句`,
    `- 检查配置\n${bMark}\n- 重启服务`,
    `* 第一项\n${bMark}\n* 第二项`,
    `+ 第一项\n${bMark}\n+ 第二项`,
    `1. 检查配置\n${bMark}\n2. 重启服务`,
    `1) 检查配置\n${bMark}\n2) 重启服务`,
    `${"很长的技术解释".repeat(25)}\n${bMark}\n收尾`,
    `前半句\n[[bubble:123`,
  ]) {
    const res = run(sample);
    assert.ok(!res.text.includes("[[bubble:"), `leaked bubble control marker in: ${sample} -> ${res.text}`);
    assert.equal(res.bubbles, undefined, `unexpected bubbles for: ${sample}`);
  }

  // Markdown lists keep their canonical text completely intact while staying a single bubble.
  assert.deepEqual(run(`1. 检查配置\n${bMark}\n2. 重启服务`), {
    text: "1. 检查配置\n2. 重启服务",
    kind: undefined,
    bubbles: undefined,
  });
  assert.deepEqual(run(`- 检查配置\n${bMark}\n- 重启服务`), {
    text: "- 检查配置\n- 重启服务",
    kind: undefined,
    bubbles: undefined,
  });

  // Protected non-control examples in fenced code blocks, blockquotes or inline code survive verbatim without producing multi-bubbles.
  for (const literalExample of [
    "示例如下：\n```text\n[[bubble:example]]\n```",
    "示例如下：\n```text\n[[bubble:<turnKey>]]\n```\n请按需解析。",
    "说明：在代码里写 `[[bubble:example]]` 即可，不会触发拆气泡。",
    "> 协议示例：[[bubble:example]]",
  ]) {
    for (let i = 0; i <= literalExample.length; i++) {
      const stream = new StickerProjection(key);
      const out = stream.push(literalExample.slice(0, i)) + stream.push(literalExample.slice(i));
      const done = stream.finish();
      assert.equal(out + done.tail, literalExample, `split at ${i} altered protected example`);
      assert.equal(done.bubbles, undefined);
    }
    assert.deepEqual(run(literalExample), {
      text: literalExample,
      kind: undefined,
      bubbles: undefined,
    });
  }

  assert.equal(opaqueHasStickerText({ type: "thinking", thinking: `先拆一句 ${bMark}` }), true);
  assert.equal(opaqueHasStickerText({ type: "reasoning", summary: [{ text: `贴纸 ${mark}` }] }), true);
  assert.equal(opaqueHasStickerText({ type: "thinking", thinking: "普通思考过程" }), false);
});

test("optional standalone sticker is a whole, unique, turn-scoped frame; a divider or forged marker never counts", () => {
  const read = (parts: string[]) => {
    const p = new StickerProjection(key, true);
    const body = parts.map(chunk => p.push(chunk)).join("");
    const {tail, kind} = p.finish();
    return {text: body + tail, kind};
  };
  for (const suffix of ["","\n","\r\n","\r"]) {
    const input=mark+suffix;
    for (let i=0;i<=input.length;i++) assert.deepEqual(read([input.slice(0,i),input.slice(i)]),{text:"",kind:"cheer"});
  }
  for(const s of [`[[bubble:${key}]]`, `[[bubble:${key}]]\n${mark}`, mark+"\n"+mark, mark.slice(0,-1), "[[rx:ffffffffff:cheer]]", `[[rx:${key}:nope]]`]){
    const r=read([...s]);assert.equal(r.kind,undefined,s);assert(!r.text.includes("[["),s);
  }
  assert.deepEqual(parse([mark]),["",undefined],"standalone is opt-in only; text required by default");
});
