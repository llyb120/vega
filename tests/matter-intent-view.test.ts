import test from "node:test";
import assert from "node:assert/strict";
import { matterChoices, matterResponse, mergeMatterPages, matterIntentState } from "../web/src/matter-intent-view.js";
const version=(v:number,r:number,goal:string,more={})=>({version:v,revision:r,goal,acceptance:"实际验收",counterexample:"不能只看标题",at:1000+v*100,...more});
const task=(id:string,matterId:string|undefined,more={})=>({id,matterId,employeeId:"bot-a",title:"同名任务",status:"running",createdAt:1000,revision:0,...more});
test("selector groups exact authorized matter IDs only, keeps same-title same-chain legacy tasks independent",()=>{
 const tasks=[task("a","m1"),task("b","m1",{createdAt:2000}),task("c","m2",{chainId:"same"}),task("d",undefined,{chainId:"same"}),task("old2",undefined,{chainId:"same"}),task("foreign","m1",{employeeId:"bot-b"}),task("template",undefined,{schedule:{repeat:true}})];
 const choices=matterChoices("bot-a",tasks);
 assert.equal(choices.length,4);
 assert.deepEqual(choices.find(m=>m.key==="matter:m1")?.members.map((m:{id:string})=>m.id),["b","a"]);
 assert.equal(choices.find(m=>m.key==="matter:m1")?.anchor,"b");
 assert.deepEqual(choices.filter(m=>m.legacy).map(m=>m.anchor).sort(),["d","old2"]);
 assert(!JSON.stringify(choices).includes("foreign"));assert.deepEqual(matterChoices("",tasks),[]);
 assert.deepEqual(matterChoices("other-bot",tasks),[]);
 // employee.tasks is authoritative for ALL active rows: no focused-task fallback.
 assert.deepEqual(matterChoices("bot-a",[]),[]);
 const states=["queued","running","recovering","deferred","waiting","approval","review_paused","done","failed","stopped","cancelled","sealed","deleted"];
 const live=matterChoices("bot-a",states.map(status=>task(status,"m",{status})));
 assert.deepEqual(new Set(live.flatMap(c=>c.members.map((m:{id:string})=>m.id))),new Set(states.slice(0,7)));
});
test("actual matter response requires every row's authorized identity, paging cursor and legacy anchor",()=>{
 const choices=matterChoices("bot-a",[task("a","m"),task("b","m"),task("old",undefined)]);
 const group=choices.find(m=>m.key==="matter:m")!, legacy=choices.find(m=>m.key==="task:old")!;
 const page={view:"active",registered:true,matterId:"m",title:"真实事项",createdAt:1000,tasks:[task("b","m")],hasMore:true,nextBefore:"0000000000002000:b"};
 const one=matterResponse("bot-a",group,"a",page);
 const two=matterResponse("bot-a",group,"a",{...page,tasks:[task("a","m"),task("b","m")],hasMore:false,nextBefore:null},one.nextBefore);
 assert.throws(()=>matterResponse("bot-a",group,"a",{...page,view:undefined}));
 assert.throws(()=>matterResponse("bot-a",group,"a",{...page,tasks:[task("b","m",{status:"done"})]}));
 assert.equal(one.title,"真实事项");assert.equal(mergeMatterPages(one,two).tasks.length,2);
 assert.throws(()=>matterResponse("bot-a",group,"a",{...page,matterId:"m2"}));
 assert.throws(()=>matterResponse("bot-a",group,"a",{...page,tasks:[task("foreign","m",{employeeId:"bot-b"})]}));
 assert.throws(()=>matterResponse("bot-a",group,"a",{...page,tasks:[task("b","m2")]}));
 assert.throws(()=>matterResponse("bot-a",group,"foreign",page));
 assert.throws(()=>matterResponse("bot-a",group,"a",page,page.nextBefore));
 const old={view:"active",registered:false,matterId:null,tasks:[task("old",undefined)],hasMore:false};
 assert.equal(matterResponse("bot-a",legacy,"old",old).legacy,true);
 assert.throws(()=>matterResponse("bot-a",legacy,"old",{...old,tasks:[task("a",undefined)]}));
 assert.throws(()=>matterResponse("bot-a",legacy,"old",{...old,tasks:[task("old",undefined),task("old2",undefined)]}));
 assert.throws(()=>mergeMatterPages(one,matterResponse("bot-a",legacy,"old",old)));
});
test("current task-revision intent retains distinct goals, exact dedup only, and no stale pending question",()=>{
 const tasks=[
  task("a","m",{title:"甲",currentIntentVersion:2,revision:2,requirementHistory:[version(1,1,"旧目标"),version(2,2,"当前目标",{change:"改为当前目标"})]}),
  task("b","m",{title:"乙",currentIntentVersion:1,revision:1,requirementHistory:[version(1,1,"另一个目标")]}),
  task("c","m",{title:"丙",currentIntentVersion:1,revision:1,requirementHistory:[version(1,1,"当前目标")]}),
  task("stale","m",{revision:2,requirementHistory:[version(1,1,"旧问题",{question:"过期问题"})]}),
  task("question","m",{currentIntentVersion:1,revision:2,requirementHistory:[version(1,2,"待决",{question:"现在要确认什么"})]}),
  task("malformed","m",{revision:1,requirementHistory:[version(1,1,"不能复活的旧记录"),{goal:"无效末项"}]}),
 ];
 const state=matterIntentState({tasks});
 assert.equal(state.cards.length,2);assert.equal(state.cards[0].goal,"当前目标");assert.deepEqual(state.cards[0].sources.map((s:{id:string})=>s.id),["a","c"]);
 assert.equal(state.cards[1].goal,"另一个目标");assert(!JSON.stringify(state.cards).includes("旧目标"));assert(!JSON.stringify(state.cards).includes("不能复活"));
 assert.equal(state.pending.find(p=>p.id==="stale")?.question,"");assert.equal(state.pending.find(p=>p.id==="question")?.question,"现在要确认什么");
 assert(state.events.some(e=>e.taskId==="a"&&e.kind==="历史意图"&&e.text==="旧目标"));assert(state.events.some(e=>e.taskId==="a"&&e.kind==="当前意图"&&e.text==="改为当前目标"));
});
test("single timeline contains recorded progress and results only, sorted by true time",()=>{
 const tasks=[task("a","m",{status:"done",finishedAt:3000,summary:"只核对了套餐",partial:true,progress:{at:2500,text:"最终进展"}}),task("b","m",{status:"failed",summary:"没有结束时间"})];
 const state=matterIntentState({tasks});
 assert.deepEqual(state.events.map(e=>e.at),[3000,2500,1000,1000]);assert.equal(state.events[0].kind,"部分交付");assert.equal(state.events[0].text,"只核对了套餐");assert.equal(state.events[0].tone,"warn");
 assert(!state.events.some(e=>e.text==="前一阶段"));assert(!state.events.some(e=>e.id==="b:result"));
});

test("explicit alignment OFF suppresses historical records without claiming they never existed",()=>{
 const state=matterIntentState({tasks:[task("off","m",{requirementAlignment:false,requirementHistory:[version(1,0,"不可展示的意图")]})]});
 assert.equal(state.cards.length,0);
 assert.equal(state.pending[0].reason,"需求对齐已关闭，未展示意图记录");
 assert.equal(state.pending[0].actionable,false);
 assert(!JSON.stringify(state).includes("不可展示的意图"));
});

test("historical unknowns are neutral, current unrecorded or pending tasks remain actionable",()=>{
 const state=matterIntentState({tasks:[task("old","m",{status:"done"}),task("running","m"),task("pending","m",{status:"waiting",currentIntentVersion:1,requirementHistory:[version(1,0,"待定",{question:"确认范围"})]})]});
 assert.equal(state.pending.find(x=>x.id==="old")?.actionable,false);
 assert.equal(state.pending.find(x=>x.id==="running")?.actionable,true);
 assert.equal(state.pending.find(x=>x.id==="pending")?.question,"确认范围");
});
