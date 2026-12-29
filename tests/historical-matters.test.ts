import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Store} from "../server/core/store";
import {HistoryCatalog} from "../server/core/historical-matters";

test("historical matter projection survives DB restart; long explicit lineage and keysets preserve each original without rewriting one row",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"historical-matters-")),path=join(dir,"test.db");
 const scope={employee:"history-test-bot",owner:"owner",user:"owner",mine:true};
 let s=await Store.open(path);
 t.after(async()=>{await s.close();await rm(dir,{recursive:true,force:true});});
 const num=153;
 await s.transaction(async()=>{
  for(let i=0;i<num;i++){
   const task={id:"old-"+i,employeeId:scope.employee,creatorId:"owner",createdAt:1000+Math.floor(i/2),status:"sealed",
    title:"版本 "+i,chainId:"old-confirmed-chain",chainSeq:i+1,owner:{token:""},...(i>0&&{edgeKind:"follow_up",origin:"old-"+(i-1),parentId:"old-"+(i-1)})};
   await s.putEmployeeTask(scope.employee,task.id,false,task.createdAt,JSON.stringify(task));
  }
 });
 const before=await s.employeeTasks(scope.employee),reads=async()=>{
  const request=()=>new HistoryCatalog(s,scope);
  const list=await request().list(),byLeaf=await request().byTask("old-"+(num-1));
  assert.equal(list.items[0].anchor,"old-0","do not show empty directory while the root is on a later page");
  assert.equal(byLeaf?.id,list.items[0].id);
  const directory=[...list.items];let pageCursor=list.before;
  for(let i=0;pageCursor&&i<20;i++){const p=await request().list(pageCursor);directory.push(...p.items);pageCursor=p.before;}
  assert(!pageCursor);assert.deepEqual(directory.map(x=>x.anchor),["old-0"],"sparse legacy root must not be emitted twice across directory pages");

  const all:string[]=[];let next:string|undefined=undefined;
  do{const page=await request().records("old-0",next);assert(page);all.push(...page.records.map(r=>r.task));next=page.before;}while(next);
  assert.equal(new Set(all).size,num);assert.equal(all.length,num);assert.deepEqual(all,Array.from({length:num},(_,i)=>"old-"+(num-1-i)));
  assert.deepEqual(await s.employeeTasks(scope.employee),before);assert.equal((await s.all("SELECT id FROM objects WHERE kind=?","matter:"+scope.employee)).length,0);
  return byLeaf;
 };
 const first=await reads();await s.close();s=await Store.open(path);assert.deepEqual(await reads(),first);
});

test("directory state follows proven active descendants beyond the old partial active scan",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"matter-activity-")),s=await Store.open(join(dir,"state.db"));
 t.after(async()=>{await s.close();await rm(dir,{recursive:true,force:true});});
 const scope={employee:"activity-bot",owner:"owner",user:"owner",mine:true};
 const row=(id:string,createdAt:number,status:string,extra={})=>({id,employeeId:scope.employee,creatorId:"owner",createdAt,status,title:"一个事项",owner:{token:""},...extra});
 const save=(r:ReturnType<typeof row>,active:boolean)=>s.putEmployeeTask(scope.employee,r.id,active,r.createdAt,JSON.stringify(r));
 const root=row("base",1,"done",{chainId:"actual",chainSeq:1}),other=row("other",2,"done");
 const child=row("child",3,"running",{chainId:"actual",chainSeq:2,parentId:"base",origin:"base",edgeKind:"follow_up"});
 await save(root,false);await save(other,false);await save(child,true);
 const read=()=>new HistoryCatalog(s,scope);
 const result=await read().list(undefined,undefined,root.id);
 assert.equal(result.focused?.activity,"working");
 assert.equal(result.items.find(x=>x.anchor===other.id)?.activity,"quiet");
 await save({...child,status:"queued"},true);
 assert.equal((await read().list(undefined,undefined,root.id)).focused?.activity,"queued");
 // Older active children remain exact even behind more than 128 newer
 // active rows. The index is paged by metadata, not old history bodies.
 await s.transaction(async()=>{for(let n=0;n<128;n++)await save(row("new-"+n,10+n,"queued"),true);});
 assert.equal((await read().list(undefined,undefined,root.id)).focused?.activity,"queued");
});


test("execution activity uses global active-first time keysets, actual membership, and bounded reader notes",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"matter-activity-order-")),store=await Store.open(join(dir,"test.db"));
 t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
 const scope={employee:"activity-employee",owner:"owner",user:"owner",mine:true};
 const common={employeeId:scope.employee,creatorId:scope.owner,status:"done",title:"Activity task",owner:{token:""},chainId:"activity-chain"};
 const put=async(record:any)=>store.putEmployeeTask(scope.employee,record.id,record.status==="running",record.createdAt,JSON.stringify(record));
 const root={...common,id:"activity-root",createdAt:1000,finishedAt:1010,chainSeq:1,summary:"UNPUBLISHED_OWNER_SUMMARY",result:"UNPUBLISHED_RAW_RESULT",completion:"UNPUBLISHED_COMPLETION",deliveryVersions:[{ownerOnly:"owner",status:"final",id:"unpublished-draft"}]};await put(root);
 for(let i=2;i<=35;i++)await put({...common,id:"activity-"+i,createdAt:1000+i,finishedAt:2000+(35-i),chainSeq:i,edgeKind:"follow_up",parentId:root.id,origin:root.id});
 await put({...common,id:"activity-running",status:"running",createdAt:1001,progress:[{at:1002,text:"OWNER_PROGRESS_".repeat(100)}],chainSeq:36,edgeKind:"follow_up",parentId:root.id,origin:root.id});
 await put({...common,id:"activity-unrelated",creatorId:"other",createdAt:9999,finishedAt:9999,chainSeq:37,edgeKind:"follow_up",parentId:root.id,origin:root.id});
 await put({...common,id:"activity-draft",status:"running",createdAt:1900,progress:[{at:1901,text:"PRIVATE_DRAFT"}],deliveryVersions:[{ownerOnly:"other"}],chainSeq:38,edgeKind:"follow_up",parentId:root.id,origin:root.id});
 let before:string|undefined,all:any[]=[];
 do{
  const page=await new HistoryCatalog(store,scope).activity(root.id,before);assert(page);all.push(...page.records);before=page.before;
 }while(before);
 assert.equal(all.length,37);assert.deepEqual(all.slice(0,3).map(x=>x.task),["activity-draft","activity-running","activity-2"]);
 assert.equal(all[0].note,undefined);assert.equal(all[1].note.length,260);assert(all.filter(x=>x.status==="done").every(x=>x.note===undefined&&x.noteKind===undefined));assert(!JSON.stringify(all).includes("UNPUBLISHED_"));assert.equal(all.some(x=>x.task==="activity-unrelated"),false);assert.equal(new Set(all.map(x=>x.task)).size,all.length);
 const member=await new HistoryCatalog(store,{...scope,user:"member",mine:false}).activity(root.id);assert(member);assert(member.records.every(x=>x.note===undefined));
 assert.equal((await new HistoryCatalog(store,scope).activity(root.id,undefined,"activity-unrelated"))?.records.length,0);
});
