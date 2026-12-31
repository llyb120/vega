import test from "node:test";
import assert from "node:assert/strict";
import { ProtocolTextGate, protocolOnly } from "../server/core/assistant-output-protocol";
import { hasDsmlArguments, hasDsmlLeak, normalizeDsmlArguments, projectDsmlHistory } from "../server/core/dsml";

test("DSML control fragments are held across every stream boundary, including after ordinary prose", () => {
  for (const tag of [
    "<｜DSML｜function_calls>", "<|DSML|tool_calls>", "<｜DSML｜ calls>",
    '<｜DSML｜invoke name="read">', "<｜DSML｜ invoke name__>",
    "</｜DSML｜ parameter_freeform?: null, ", "</|DSML|invoke>", "<｜DSML｜",
  ]) {
    const prefix = "Hello. ";
    const text = prefix + tag;
    assert.equal(protocolOnly(text)?.kind, "dsml");
    for (let at = 1; at < text.length; at++) {
      const gate = new ProtocolTextGate();
      const first = text.slice(0,at);
      const shown = gate.push(first,first) + gate.push(text,text.slice(at));
      assert.equal(shown, prefix);
      assert(gate.withheld());
    }
  }
});

test("DSML examples in code, unrelated tags and incomplete angle brackets survive exactly once", () => {
  for (const text of [
    "说明：`<｜DSML｜ invoke name__>`。", "Example:\n```xml\n<|DSML|calls>\n</|DSML|calls>\n```",
    "~~~xml\n<｜DSML｜ invoke name__>\n~~~", "A < B and C </", "Other <|tool|> markers", "DSML",
  ]) {
    assert(!hasDsmlLeak(text));
    assert(!hasDsmlArguments({nested:[{value:text}]}));
    for (const dsmlOnly of [true,false]) {
      const gate = new ProtocolTextGate(dsmlOnly);
      let full = "", shown = "";
      for (const c of text) {
        full += c;
        shown += gate.push(full,c);
      }
      assert.equal(shown + gate.remaining(full), text);
    }
  }
});

test("DSML never guesses missing JSON, converts printed calls, or edits argument values", () => {
  const suffix = "</｜DSML｜ invoke>";
  for (const raw of [
    '{"a":1' + suffix, '{"a":{}} extra' + suffix, '{"a":}' + suffix,
    '{"a":1}<｜DSML｜ invoke name="read">', JSON.stringify({name:"data" + suffix}),
    '<｜DSML｜ invoke name="read">{}' + suffix,
  ]) assert.equal(normalizeDsmlArguments(raw),raw);
  assert(hasDsmlArguments({nested:[{value:"leftover" + suffix}]}));
  assert(hasDsmlArguments({__invalidJson:'{"a":"broken' + suffix}));
  assert.equal(normalizeDsmlArguments('{"a":"}"}  '+suffix),'{"a":"}"}');
});

test("DSML in a nested tool return is isolated only in the request view", () => {
  const nested = JSON.stringify({result:'<｜DSML｜ calls><｜DSML｜ invoke name="read">'});
  const row = {role:"tool" as const,name:"any_tool",text:JSON.stringify({preview:nested,ok:true})};
  const wire = projectDsmlHistory(row);
  assert(row.text.includes("DSML"));
  assert(!wire.text?.includes("DSML"));
  assert.equal(JSON.parse(wire.text!).ok,true);
  assert.equal(typeof JSON.parse(JSON.parse(wire.text!).preview).result,"string");
});
