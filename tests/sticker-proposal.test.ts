import test from "node:test";
import assert from "node:assert/strict";
import { StickerProjection, stickerTurnHint, stickerTurnKey } from "../server/core/sticker-proposal";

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
