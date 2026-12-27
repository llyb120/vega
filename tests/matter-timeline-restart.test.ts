import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {start} from "./fixtures/dm-route-crash";
import {readMatterFeed,indexMatterStep,readBotArtifactFeed} from "../server/core/matter-outcomes";
import {historyPublicationGrant} from "../server/core/bot-sharing";

test("a real reopened engine and SQLite database preserve the unified cursor, revision family and authenticated clarification",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-unified-timeline-restart-")),db=join(dir,"state.db");
 let f=await start(db);let stopped=false;
 t.after(async()=>{if(!stopped)await f.stop();await rm(dir,{recursive:true,force:true});});
 await f.store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","operator",0,Date.now(),0);
 const bot=await f.engine.employee.for((await f.engine.employee.create({name:"same matter",cwd:dir},"owner")).id);
 const id=(await bot.execute("",{action:"add",kind:"todo",title:"平台价格",text:"调查平台价格"})).value.id;
 const session=await f.store.newSession({employeeId:bot.employeeId,taskId:id,ownerId:"owner",cwd:dir});
 const at=Date.now()-1000;
 const add=async(label:string,text:string,time:number,family?:string)=>{
  await bot.updateTask(id,async task=>{
   const step={session:session.id,ref:1,fingerprint:"fixture/"+text,at:time,step:1,explicitLabel:true,label,text,revisionFamily:family};
   (task.stepOutputs||=[]).push(step);await indexMatterStep(f.store,bot.employeeId,"owner",task,step);
  });
 };
 await add("价目表","四十八元。",at,"actual-family");
 await bot.control({id,action:"resume",text:"只核对官网新价格。"},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
 await add("价目表","四十二元。",at+1,"actual-family");
 await add("适用区域","适用条件已登记。",Date.now()+100);
 await bot.updateTask(id,t=>{t.status="done";});
 const fake=t.mock.method(f.engine.providers,"chat",async()=>{throw Error("timeline called a model")});
 const view={user:"owner",mine:true,writable:true,alignment:true,grant:await historyPublicationGrant(f.store,bot.employeeId,"owner","owner")};
 const read=(engineBot:typeof bot,st=f.store,before?:string,limit=1)=>engineBot.findTask(id).then(anchor=>readMatterFeed(st,engineBot.employeeId,"owner",anchor!,view,"timeline",limit,before));
 const expected=await read(bot,f.store,undefined,50) as any;
 assert.equal(expected.cards.find((c:any)=>c.title==="价目表")?.previous?.text,"四十八元。");
 assert(expected.cards.some((c:any)=>c.kind==="clarification"&&c.text==="只核对官网新价格。"));
 const head=await read(bot) as any;assert(head.before);assert.equal(fake.mock.callCount(),0);
 const fullArtifact=await readBotArtifactFeed(f.store,bot.employeeId,"owner",view,50) as any;
 const artifactHead=await readBotArtifactFeed(f.store,bot.employeeId,"owner",view,1) as any;
 assert(artifactHead.before);assert.equal(fullArtifact.cards.length,2);

 await f.stop();stopped=true;
 f=await start(db);stopped=false;
 const restored=await f.engine.employee.for(bot.employeeId),again=t.mock.method(f.engine.providers,"chat",async()=>{throw Error("restored timeline called a model")});
 const found=[...head.cards];let cursor=head.before;
 for(let i=0;cursor&&i<20;i++){const p=await read(restored,f.store,cursor) as any;found.push(...p.cards);cursor=p.before;}
 assert(!cursor);assert.deepEqual(found,expected.cards);
 const artifactWalk=[...artifactHead.cards];let artifactCursor=artifactHead.before;
 for(let i=0;artifactCursor&&i<20;i++){const p=await readBotArtifactFeed(f.store,bot.employeeId,"owner",view,1,artifactCursor) as any;artifactWalk.push(...p.cards);artifactCursor=p.before;}
 assert(!artifactCursor);assert.deepEqual(artifactWalk,fullArtifact.cards,"persisted opaque Bot cursor lost its original ordered snapshot after restart");
 const revision=fullArtifact.cards.find((c:any)=>c.title==="价目表");
 const version=(await readBotArtifactFeed(f.store,bot.employeeId,"owner",view,20,undefined,revision.key) as any).card;
 assert.equal(version.detail,"四十二元。");assert(version.older);
 assert.equal((await readBotArtifactFeed(f.store,bot.employeeId,"owner",view,20,undefined,version.older) as any).card.detail,"四十八元。");
 assert.equal(again.mock.callCount(),0);
});
