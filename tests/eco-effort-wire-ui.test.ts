import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer as http } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createApp, eventHandler, getQuery, readBody, toNodeListener } from "h3";
import { createServer as vite } from "vite";
import vue from "@vitejs/plugin-vue";
import { Catalog } from "../server/core/catalog";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { Engine } from "../server/core/engine";
import { Providers } from "../server/core/provider";
import { browserFixtureResult } from "./browser-fixture-result";

const base = "kimi-k3.2-flash", eco = base + "-eco";
const routes = { od: "OpenDesign", mj: "梦嘉" };
const directory = {
  moonshotai: { models: { [base]: {
    reasoning: true, reasoning_options: [{ type: "effort", values: ["low", "high"] }],
    modalities: { input: ["text", "image"] }, limit: { context: 1048576, output: 32000 },
    provider: { npm: "@ai-sdk/anthropic" },
  } } },
  opendesign: { models: { [eco]: { name: eco } } },
};
async function fixture(t: TestContext) {
  await mkdir(".tmp", { recursive: true });
  const dir = await mkdtemp(join(process.cwd(), ".tmp", "eco-wire-ui-"));
  const path = join(dir, "fixture.sqlite");
  let store = await Store.open(path);
  const providers = new Providers();
  const declared = new Map<string, { reasoning?: boolean; reasoning_options?: object[] }>();
  const extraRows = new Map<string, Array<Record<string, any>>>();
  const calls: Array<{ provider: string; payload: Record<string, any> }> = [];
  let hits = 0;
  const mock = http(async (req, res) => {
    const match = /^\/(od|mj)\/v1\/(models|chat\/completions)$/.exec(req.url || "");
    if (!match) { res.writeHead(404); res.end(); return; }
    const [, provider, endpoint] = match;
    if (endpoint === "models") {
      hits++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [
        { id: base, context_length: 1048576, max_output_tokens: 32000, input_modalities: ["text", "image"] },
        { id: eco, max_output_tokens: 8192, context_length: 96000, ...declared.get(provider) },
        { id: "writer", reasoning: false },
        ...(extraRows.get(provider) || []),
      ] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    calls.push({ provider, payload: JSON.parse(Buffer.concat(chunks).toString()) });
    res.setHeader("content-type", "text/event-stream");
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: "synthetic-ok" }, finish_reason: "stop" }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve => mock.listen(0, "127.0.0.1", resolve));
  const addr = mock.address(); assert(addr && typeof addr === "object");
  const cfg: any = {
    provider: Object.fromEntries(Object.entries(routes).map(([pid, name]) => [pid, {
      preset: pid === "od" ? "opendesign" : "openai-compatible", name, api: "openai-completions",
      options: { baseURL: `http://127.0.0.1:${addr.port}/${pid}/v1` },
      models: { [eco]: { name: eco, limit: { context: 90000, output: 7000 }, contextSource: "manual", outputSource: "manual" } },
    }])),
    scenes: { lightweight: ["od/" + base + "/variant/low"], computer: ["od/" + base] },
  };
  await store.put("config", cfg);
  function newCatalog() {
    const c = new Catalog(store, new Subscriptions(store, ""));
    // Isolate only the public metadata source; use real discovery/conversion/cache.
    c.modelMetadata = async () => ({ at: Date.now(), data: structuredClone(directory), labs: {
      ["moonshotai/" + base]: { id: "moonshotai/" + base, limit: { context: 1048576, output: 32000 } },
    } });
    return c;
  }
  let catalog = newCatalog();
  const read = () => store.get<any>("config", {});
  const save = (value: any) => Engine.prototype.saveConfig.call({
    store, catalog, systemConfig: read, emit() {}, closing: true,
  } as any, value);
  const select = async (selection: string) => {
    const model = await catalog.resolve(await read(), selection);
    const reply = await providers.chat(model, "test only", [{ role: "user", text: "synthetic" }], [], AbortSignal.timeout(5000));
    assert.equal(reply.text, "synthetic-ok");
    return model;
  };
  const app = createApp();
  app.use("/fixture/config", eventHandler(async e => e.method === "POST" ? save(await readBody(e)) : read()));
  app.use("/fixture/models", eventHandler(async e => catalog.list(await read(), getQuery(e).force === "1")));
  const server = http(toNodeListener(app));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const backend = server.address(); assert(backend && typeof backend === "object");
  const url = `http://127.0.0.1:${backend.port}`;
  t.after(async () => {
    for (const s of [server, mock]) {
      s.closeAllConnections(); await new Promise<void>(resolve => s.close(() => resolve()));
    }
    await providers.flushUsage(); await store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  return { dir, backend: url, declared, extraRows, calls, read, save, select,
    list: async (force = false): Promise<any[]> => {
      const response = await fetch(url + "/fixture/models?force=" + (force ? "1" : "0"));
      assert.equal(response.status, 200); return response.json() as Promise<any[]>;
    },
    catalog: () => catalog,
    reopen: async () => { await store.close(); store = await Store.open(path); catalog = newCatalog(); },
    get hits() { return hits; },
  };
}

test("Kimi Eco: both HTTP gateways receive exact SKU and effort; cold cache respects refreshed restrictions", { timeout: 40000 }, async t => {
  const f = await fixture(t);
  const rows = await f.list(true);
  for (const provider of Object.keys(routes)) {
    for (const sku of [base, eco]) {
      const row = rows.find(m => m.id === provider + "/" + sku);
      assert.deepEqual(row?.variants, ["low", "high"], provider + "/" + sku + " effort choices");
      for (const effort of ["low", "high"]) {
        const model = await f.select(provider + "/" + sku + "/variant/" + effort);
        assert.equal(model.id, sku);
        const call = f.calls.at(-1)!;
        assert.equal(call.provider, provider);
        assert.equal(call.payload.model, sku);
        assert.equal(call.payload.reasoning_effort, effort);
        assert.equal(model.api, "openai-completions");
        if(sku === eco) {
          assert.equal(model.contextWindow, 90000); assert.equal(model.maxOutputTokens, 7000);
          assert.equal(call.payload.max_tokens, 7000);
        }
      }
    }
    assert.deepEqual(rows.find(m => m.id === provider + "/writer")?.variants, []);
    await assert.rejects(f.select(provider + "/writer/variant/high"), /Variant not configured/);
  }
  assert.equal(f.calls.length, 8);

  // Persist real discovery results as the settings editor would.
  const saved = await f.read();
  for (const pid of Object.keys(routes)) {
    const p = await f.catalog().provider(saved.provider[pid], saved);
    saved.provider[pid].models = (await f.catalog().discoverModels(p)).models;
  }
  saved.scenes.lightweight = ["mj/" + eco + "/variant/high"];
  await f.save(saved);
  const hits = f.hits;
  await f.reopen();
  assert.equal((await f.read()).scenes.lightweight[0], "mj/" + eco + "/variant/high");
  assert.deepEqual((await f.list()).find(m => m.id === "mj/" + eco)?.variants, ["low", "high"]);
  assert.equal(f.hits, hits, "cold Catalog reads persistent SQLite cache");

  f.declared.set("od", { reasoning: true, reasoning_options: [{ type: "effort", values: ["low"] }] });
  f.declared.set("mj", { reasoning: true, reasoning_options: [] });
  const narrowed = await f.list(true);
  assert.deepEqual(narrowed.find(m => m.id === "od/" + eco)?.variants, ["low"]);
  assert.deepEqual(narrowed.find(m => m.id === "mj/" + eco)?.variants, []);
  for (const pid of Object.keys(routes)) {
    assert.deepEqual(narrowed.find(m => m.id === pid + "/" + base)?.variants, ["low", "high"]);
    await assert.rejects(f.select(pid + "/" + eco + "/variant/high"), /Variant not configured/);
  }
  await f.reopen();
  const cold = await f.list();
  assert.deepEqual(cold.find(m => m.id === "od/" + eco)?.variants, ["low"]);
  assert.deepEqual(cold.find(m => m.id === "mj/" + eco)?.variants, []);
  await assert.rejects(f.select("mj/" + eco + "/variant/low"), /Variant not configured/);
  await f.select("od/" + eco + "/variant/low");
  assert.equal(f.calls.length, 9);
});

test("Eco HTTP routed aliases and bare default efforts respect the actual SKU", { timeout: 40000 }, async t => {
  const f = await fixture(t);
  const dated = eco + "-1214", missing = eco + "-1220";
  const lowOnly = { reasoning: true, reasoning_options: [{ type: "effort", values: ["low"] }] };
  const highDefaults = { reasoningEffort: "high", reasoning_effort: "high", reasoning: { effort: "high", summary: "auto" } };
  const stale = { reasoning: true, variants: { high: { reasoningEffort: "high" } } };
  f.extraRows.set("od", [{ id: dated, ...lowOnly }]);
  const saved = await f.read();
  Object.assign(saved.provider.od.models, {
    "display-eco": { ...stale, localModel: eco, name: "Mapped exact Eco" },
    "display-date": { ...stale, localModel: dated, name: "Mapped dated Eco", options: highDefaults },
    "display-missing-eco": { ...stale, localModel: missing, name: "Mapped unlisted Eco", options: highDefaults },
  });
  // This display SKU exists in the gateway directory. Nevertheless the actual writer,
  // not the display Eco SKU, authorizes what can be requested.
  Object.assign(saved.provider.mj.models[eco], { ...stale, localModel: "writer", options: highDefaults });
  Object.assign(saved.provider.od.options, highDefaults);
  await f.save(saved);
  const rows = await f.list(true);
  const variants = (id: string) => rows.find(m => m.id === id)?.variants;
  const noEffort = (body: Record<string, any>, selection: string) => {
    assert.equal(body.reasoningEffort, undefined, selection + " camel default");
    assert.equal(body.reasoning_effort, undefined, selection + " snake default");
    assert.equal(body.reasoning?.effort, undefined, selection + " nested default");
  };
  assert.deepEqual(variants("od/display-eco"), ["low", "high"]);
  assert.deepEqual(variants("od/display-date"), ["low"]);
  assert.deepEqual(variants("od/display-missing-eco"), []);
  assert.deepEqual(variants("mj/" + eco), []);
  for (const [selection, actual, effort] of [
    ["od/display-eco/variant/high", eco, "high"],
    ["od/display-date/variant/low", dated, "low"],
  ]) {
    const model = await f.select(selection);
    assert.equal(model.id, actual);
    const body = f.calls.at(-1)!.payload;
    assert.equal(body.model, actual);
    assert.equal(body.reasoning_effort, effort);
    assert.notEqual(body.reasoning?.effort, effort === "low" ? "high" : "low");
  }
  const calls = f.calls.length;
  for (const selection of ["od/display-date/variant/high", "od/display-missing-eco/variant/high", "mj/" + eco + "/variant/high"])
    await assert.rejects(f.select(selection), /Variant not configured/);
  assert.equal(f.calls.length, calls);
  for (const [selection, actual] of [
    ["od/display-date", dated], ["od/display-missing-eco", missing], ["mj/" + eco, "writer"],
  ]) {
    const model = await f.select(selection);
    const body = f.calls.at(-1)!.payload;
    assert.equal(model.id, actual); assert.equal(body.model, actual);
    noEffort(body, selection);
  }

  // Exercise both provider-level and model-level default options against exact
  // false, empty and low-only declarations on the real, not redirected, Eco SKU.
  const defaults = await f.read();
  defaults.provider.od.models[eco].options = highDefaults;
  Object.assign(defaults.provider.od.models[eco], {
    reasoningEffortOverride: true, reasoningEfforts: ["high", "low"],
  });
  await f.save(defaults);
  for (const declaration of [{ reasoning: false }, { reasoning: true, reasoning_options: [] }, lowOnly]) {
    f.declared.set("od", declaration);
    const refreshed = await f.list(true);
    assert.deepEqual(refreshed.find(m => m.id === "od/" + eco)?.variants,
      declaration === lowOnly ? ["low"] : []);
    const count = f.calls.length;
    await assert.rejects(f.select("od/" + eco + "/variant/high"), /Variant not configured/);
    assert.equal(f.calls.length, count);
    const model = await f.select("od/" + eco);
    assert.equal(model.id, eco);
    const body = f.calls.at(-1)!.payload;
    assert.equal(body.model, eco);
    noEffort(body, "od/" + eco + " " + JSON.stringify(declaration));
  }
});

test("real SceneSettings displays Eco efforts and saves/reopens exact choice on desktop and mobile", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 90000,
}, async t => {
  const f = await fixture(t);
  const server = await vite({ configFile: false, root: process.cwd(), plugins: [vue()],
    server: { host: "127.0.0.1", port: 0, watch: null, proxy: { "/fixture": f.backend } }, logLevel: "error" });
  try {
    await writeFile(join(f.dir, "index.html"), '<!doctype html><meta charset="utf-8"><div id="app"></div><pre id="result">pending</pre><script type="module" src="./fixture.js"></script>');
    await writeFile(join(f.dir, "fixture.js"), `
      import {createApp,h,nextTick,vaporInteropPlugin} from 'vue';
      import SceneSettings from '/web/src/SceneSettings.vue';
      import '/web/src/style.css';
      const result=document.querySelector('#result');
      const check=(ok,message)=>{if(!ok)throw Error(message)};
      const api=async(path,method,body)=>{
        const response=await fetch('/fixture'+path,{method,headers:{'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
        if(!response.ok)throw Error(await response.text());
        return response.json();
      };
      const base=${JSON.stringify(base)}, eco=${JSON.stringify(eco)};
      try {
        let app,config,models,updated=false,error;
        const mount=async()=>{
          app?.unmount(); config=await api('/config','GET'); models=await api('/models','GET');
          app=createApp({render:()=>h(SceneSettings,{config,models,api,onSaved:()=>{updated=true},onError:e=>{error=e}})}).use(vaporInteropPlugin);
          app.mount('#app'); await nextTick();
        };
        await mount();
        const row=()=>document.querySelector('.scene-item');
        const picker=()=>row().querySelector('.scene-row select');
        const search=()=>row().querySelector('.scene-row input[type=search]');
        const options=()=>[...picker().options].map(o=>o.value);
        const change=(el,value,type)=>{el.value=value;el.dispatchEvent(new Event(type,{bubbles:true}));};
        for(const id of ['od','mj']){
          const all=options();
          for(const sku of [base,eco])for(const effort of ['low','high']){
            const key=id+'/'+sku+'/variant/'+effort;
            check(all.includes(key),'missing '+key);
            const option=[...picker().options].find(o=>o.value===key);
            check(option.textContent.includes(sku)&&option.textContent.includes(effort),'label '+key);
          }
          check(all.includes(id+'/writer')&&!all.some(v=>v.startsWith(id+'/writer/variant/')),'writer effort');
          change(search(),eco,'input');await nextTick();
          check(options().includes(id+'/'+eco+'/variant/high'),'Eco search '+id);
          change(search(),'','input');await nextTick();
        }
        const width=Number(new URLSearchParams(location.search).get('width'));
        const chosen=(width<768?'mj':'od')+'/'+eco+'/variant/high';
        change(picker(),chosen,'change');await nextTick();
        document.querySelector('.card-head button').click();
        for(let i=0;i<150&&!updated&&!error;i++)await new Promise(r=>setTimeout(r,30));
        check(!error&&updated,'save failed: '+error);
        check((await api('/config','GET')).scenes.lightweight[0]===chosen,'not saved to backend');
        await mount(); check(picker().value===chosen,'selection lost on remount');
        check(picker().selectedOptions[0].textContent.includes(eco),'Eco label lost');
        result.textContent='ok';
      }catch(e){result.textContent=e.stack||String(e)}
    `);
    await server.listen();
    const at=server.httpServer!.address(); assert(at&&typeof at==="object");
    for(const [width,height] of [[1280,850],[390,844]]) {
      const report=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",
        `http://127.0.0.1:${at.port}/.tmp/${basename(f.dir)}/index.html?width=${width}`,
        join(f.dir,"profile-"+width),{width,height,touch:width<768,timeoutMs:35000});
      assert.equal(report,"ok",width+": "+report);
      await f.reopen();
      assert.equal((await f.read()).scenes.lightweight[0],(width<768?"mj":"od")+"/"+eco+"/variant/high");
    }
  }finally{await server.close();}
});
