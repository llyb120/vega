import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, toNodeListener } from "h3";
import sharp from "sharp";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import { Catalog } from "../server/core/catalog";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import { Tools } from "../server/core/tools";
import gate from "../server/middleware/auth";
import router from "../server/routes/api/[...path]";

test("read: the same parallel file batch with or without an irrelevant crop finishes in one tool round", {timeout: 30000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "vega-read-crop-"));
  const server = createServer(toNodeListener(createApp().use(gate).use("/api", router)));
  await new Promise<void>((ok, no) => { server.once("error", no); server.listen(0, "127.0.0.1", ok); });
  const address = server.address(); assert(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const env = {DB_TYPE:"sqlite", VEGA_DB:join(dir,"db"), VEGA_WORKSPACE_ROOT:dir, VEGA_TOKEN:"synthetic-read-crop",
    VEGA_PUBLIC_URL:origin, VEGA_CLOUD_ISOLATION:"0"};
  const before = new Map(Object.keys(env).map(k => [k,process.env[k]])); Object.assign(process.env, env);
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); await close?.();
    for (const [k,v] of before) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await rm(dir,{recursive:true,force:true});
  });
  t.mock.method(Catalog.prototype,"modelMetadata",async () => ({at:Date.now(),data:{}}));
  t.mock.method(ChromeBridge.prototype,"start",async () => {});
  t.mock.method(HeadlessBrowser.prototype,"start",async () => {});
  const app = await initialize("",""), {engine,store} = app; engine.employee.closed = true;
  close = createShutdownLifecycle(app,{disabled:true}).closeAll;
  await store.put("config",{model:"fixture/m",scenes:{lightweight:["fixture/m"],coding:["fixture/m"]},
    provider:{fixture:{api:"openai-completions",baseURL:"http://127.0.0.1:1",models:{m:{limit:{context:128000,output:8192}}}}}});
  const headers: Record<string,string> = {Origin:origin,"Content-Type":"application/json"};
  const call = async (path:string,body?:object) => {
    const res = await fetch(origin+"/api/"+path,{headers,method:body?"POST":"GET",body:body?JSON.stringify(body):undefined});
    const data = await res.json() as any; assert.equal(res.status,200,path+": "+JSON.stringify(data));
    if (path === "auth/setup") { headers.Cookie = res.headers.get("set-cookie")!.split(";")[0]; headers["X-CSRF-Token"] = data.csrfToken; }
    return data;
  };
  await call("auth/setup",{setupToken:env.VEGA_TOKEN,username:"fixture",password:"synthetic-only-password"});
  const session = await call("sessions",{model:"fixture/m",cwd:dir});
  const files = ["source.ts","table.csv","note.md"].map(name => join(dir,name));
  for (const path of files) await writeFile(path,"excluded-first\nvisible-row\nexcluded-last");
  const crop = {x:2,y:1,width:3,height:2};
  for (const withCrop of [false,true]) {
    let rounds = 0;
    engine.providers.chat = async () => ++rounds === 1 ? {role:"assistant",calls:files.map((path,i) => ({
      id:"read-"+withCrop+"-"+i, name:"read", arguments:{path,offset:2,limit:1,...(withCrop && {crop})}
    }))} : {role:"assistant",text:"done"};
    await call("sessions/"+session.id+"/messages",{text:"Read the three requested lines."});
    const deadline = Date.now()+8000;
    while (engine.active.has(session.id) && Date.now()<deadline) await new Promise(r => setTimeout(r,10));
    assert(!engine.active.has(session.id));
    const record = await call("sessions/"+session.id);
    const receipts = record.messages.filter((m:any) => m.role==="tool" && m.callId?.startsWith("read-"+withCrop+"-"));
    assert.equal(rounds,2,"one call to request the batch, one to finish");
    assert.equal(receipts.length,3,JSON.stringify(record.messages).slice(-4000));
    for (const r of receipts) {
      assert(!r.error, r.text); assert.match(r.text,/2\|visible-row/); assert.doesNotMatch(r.text,/excluded-first|excluded-last/);
      if (withCrop) assert.match(r.text,/已忽略 crop/); else assert.doesNotMatch(r.text,/已忽略 crop/);
    }
  }

  // The same public tool as the engine used above. Probe native image pixels, blob grants,
  // archive paging and errors directly so the fixture model can't mask failures.
  const s = await store.session(session.id), cfg = await engine.config(), model = await engine.catalog.resolve(cfg,"fixture/m");
  const tools = await Tools.create(engine,s,cfg,new AbortController().signal,()=>{});
  const read = (path:string,args:Record<string,any>={}) => tools.execute({id:"direct",name:"read",arguments:{path,...args}},model);
  const archive = async (mime:string,bytes:Buffer,grant=true) => {
    const id = await store.blob(mime,bytes); if (grant) await store.grantBlob(id,s.id); return "/api/blobs/"+id;
  };
  const plain = await archive("text/plain",Buffer.from("first\nsecond\nlast"));
  const json = await archive("application/json",Buffer.from('{"first":"one","second":"two"}'));
  const csv = await archive("text/csv; charset=utf-8",Buffer.from("a,b\nc,d\ne,f"));
  const record = await store.files.write(s,"result.json",Buffer.from('{"first":"one","second":"two"}'));
  const attachment = await store.files.write(s,"attachments/readme.md",Buffer.from("first\nsecond\nlast"));
  for (const path of [plain,json,csv,store.files.url(record),store.files.url(attachment)]) {
    const args = {offset:2,limit:1}, ordinary = await read(path,args), recovered = await read(path,{...args,crop});
    assert.deepEqual(recovered.value,ordinary.value,"keep source, references, line numbers and cursor");
    assert.match(recovered.text!,/已忽略 crop/); assert(recovered.text!.includes(ordinary.text!)); assert(!recovered.images);
  }
  const src = files[0];
  for (const placeholder of [null,{}, {x:0,y:0,width:0,height:0}]) {
    const kept = await read(src,{crop:placeholder}); assert.match(kept.text!,/visible-row/); assert.doesNotMatch(kept.text!,/已忽略 crop/);
  }
  const onePixel = await read(src,{crop:{x:0,y:0,width:1,height:1}}); assert.match(onePixel.text!,/visible-row/);
  assert.match(onePixel.text!,/已忽略 crop/);
  for (const invalid of [{...crop,x:-2},{...crop,width:0},{...crop,height:1.5},{width:5},{typo:2},"bad"]) {
    await assert.rejects(read(src,{crop:invalid}),/crop/);
  }
  await assert.rejects(read(src,{crop,offset:10}),/Offset/);
  await assert.rejects(read(join(dir,"missing.txt"),{crop}),/File not found/);
  const noGrant = await archive("text/plain",Buffer.from("private synthetic"),false);
  await assert.rejects(read(noGrant,{crop}),/not accessible/);
  const foreign = await store.newSession({cwd:dir,ownerId:"synthetic-other-owner"});
  const foreignUrl = store.files.url(await store.files.write(foreign,"attachments/private.md",Buffer.from("fixture private")));
  await assert.rejects(read(foreignUrl,{crop}), /只能读取/);
  const localPdf = join(dir,"page.pdf"); await writeFile(localPdf,"%PDF-1.7\nfixture only");
  await assert.rejects(read(localPdf,{crop}), /PDF.*图片/);
  // Valid UTF-8 and no NUL is insufficient: protobuf wire fields are not readable text.
  const protobuf = Buffer.from([0x08,0x01,0x10,0x02,0x18,0x03]);
  const protoPath = join(dir,"fixture.pb"); await writeFile(protoPath,protobuf);
  const fauxText = await archive("text/plain",protobuf);
  for (const p of [protoPath,fauxText]) await assert.rejects(read(p,{crop}),/非文本控制字符/);
  const readable = join(dir,"whitespace.txt");
  await writeFile(readable,"\uFEFF标题\r\n\t值\f结尾\n");
  const whitespace = await read(readable,{crop,offset:2,limit:1});
  assert.match(whitespace.text!,/2\|\t值\f结尾/); assert.match(whitespace.text!,/已忽略 crop/);
  const localBinary = join(dir,"data.bin"); await writeFile(localBinary,Buffer.from([0,255,2]));
  await assert.rejects(read(localBinary,{crop}), /UTF-8/);
  await assert.rejects(read(await archive("application/json",Buffer.from("broken!")),{crop}), /JSON|Unexpected/);
  const pixels = await sharp({create:{width:8,height:6,channels:3,background:"#2483a2"}}).png().toBuffer();
  const image = join(dir,"neutral.bin"); await writeFile(image,pixels);
  const im = await read(image,{crop});
  assert.deepEqual(im.value.crop,{x:2,y:1,width:3,height:2}); assert(im.images?.[0].path);
  const meta = await sharp(im.images[0].path).metadata(); assert.deepEqual([meta.width,meta.height],[3,2]);
  assert.doesNotMatch(im.text!,/已忽略 crop/);
  const binaryRef = await archive("application/octet-stream",pixels);
  assert.equal((await read(binaryRef)).value.url,binaryRef);
  assert.deepEqual((await read(binaryRef,{crop})).value.crop,im.value.crop);
  await assert.rejects(read(image,{crop:{...crop,x:20}}),/bounds/);
  assert.deepEqual((await read(image,{crop:{x:0,y:0,width:1,height:1}})).value.crop,{x:0,y:0,width:1,height:1});
  await assert.rejects(read(image,{crop:{...crop,width:-1}}),/crop/);
  const badImage = join(dir,"wrong.png"); await writeFile(badImage,"not an image");
  await assert.rejects(read(badImage,{crop}),/image|format/i);
  const corrupt = await archive("image/png",pixels.subarray(0,16));
  await assert.rejects(read(corrupt,{crop}),/image|header|format|corrupt|buffer/i);
  await assert.rejects(read(await archive("text/plain",pixels),{crop}),/UTF-8|文本|encoding/i);
  const opaque = await archive("application/pdf",Buffer.from("%PDF-1.7\nfixture only"));
  assert.equal((await read(opaque)).value.url,opaque);
  await assert.rejects(read(opaque,{crop}),/原文件引用.*图片/);
});
