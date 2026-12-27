import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,rm,writeFile,mkdir} from "node:fs/promises";
import {join} from "node:path";
import {createServer} from "vite";
import vue from "@vitejs/plugin-vue";
import {browserFixtureResult} from "./browser-fixture-result";
import {chatTaskSummary} from "../server/core/chat-page";
import {replyBody} from "../server/core/review-input";
import {versionText} from "../server/core/delivery-versions";
import {sqliteDetail,sqliteVersion,sqliteText} from "./chat-export-reading-fixture.js";
import type {Task} from "../server/core/employee";

test("real compact chat export preserves separately saved same-version completion, fails closed on revoked detail and skips newer or cross-scope appendices",{skip:process.env.VEGA_TEST_CHROME!=="1",timeout:150000},async()=>{
 const root=process.cwd();await mkdir(join(root,".tmp"),{recursive:true});const dir=await mkdtemp(join(root,".tmp","chat-export-appendix-"));
 const server=await createServer({configFile:false,root,plugins:[vue()],server:{host:"127.0.0.1",port:0,watch:null},logLevel:"error"});
 try{
  const completion="另存的复测结果：断网时浏览器验证未通过。",newerCompletion="新版独立验证：不得混入旧报告。",newerBody=sqliteText+"\n\n新版正文不可混入旧版。";
  const full={id:"sqlite-task",employeeId:"sqlite-bot",title:"SQLite 核验",text:"只查 SQLite 官方文档。",summary:"SQLite 事务对比。",createdAt:1,status:"done",
   hostAcceptance:sqliteVersion.hostAcceptance,deliveryVersions:[sqliteVersion],deliveryQuality:"partial",caveats:["本版暂无跨主机验证。"],
   deliverable:sqliteText,completion,result:sqliteText+"\n\n---\n\n**验证证据**\n\n"+completion} as unknown as Task;
  const v2={...sqliteVersion,id:"sqlite-version-2",number:2,hostAcceptance:{...sqliteVersion.hostAcceptance,digest:"pr-"+"9".repeat(64)}};
  const newer={...full,hostAcceptance:v2.hostAcceptance,deliveryVersions:[sqliteVersion,v2],deliverable:newerBody,completion:newerCompletion,result:newerBody+"\n\n---\n\n**验证证据**\n\n"+newerCompletion} as unknown as Task;
  function snapshot(task:Task,version:typeof sqliteVersion){return {...sqliteDetail,...version,text:versionText(task.summary||"",replyBody(task,task.summary||"",task.deliverable||"",task.completion||""))}}
  const compact=chatTaskSummary(full),compactNewer=chatTaskSummary(newer),d1=snapshot(full,sqliteVersion),d2=snapshot(newer,v2);
  assert.equal(compact.reportOmitted,true);assert.ok(!("completion" in compact)&&!("deliverable" in compact)&&!("result" in compact));assert.ok(!d1.text.includes(completion));
  await writeFile(join(dir,"data.json"),JSON.stringify({full,compact,newer,compactNewer,d1,d2,completion,newerCompletion,newerBody,v1:sqliteVersion,v2}));
  await writeFile(join(dir,"index.html"),'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>#result{display:none}</style></head><body><div id="fixture"></div><pre id="result">pending</pre><script type="module" src="./scenario.js"></script></body></html>');
  await writeFile(join(dir,"scenario.js"),await readFile(join(root,"tests/chat-export-appendix.browser-fixture.js")));
  await server.listen();const a=server.httpServer!.address() as {port:number};const url="http://127.0.0.1:"+a.port+"/"+dir.slice(root.length+1)+"/index.html";
  for(const width of [390,1280])assert.equal(await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",url,join(dir,String(width)),{width,height:width===390?844:770,timeoutMs:35000}),"PASS",width+"px compact report");
 }finally{await server.close();await rm(dir,{recursive:true,force:true});}
});
