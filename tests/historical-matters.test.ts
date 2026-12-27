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
  const all:string[]=[];let next:string|undefined=undefined;
  do{const page=await request().records("old-0",next);assert(page);all.push(...page.records.map(r=>r.task));next=page.before;}while(next);
  assert.equal(new Set(all).size,num);assert.equal(all.length,num);assert.deepEqual(all,Array.from({length:num},(_,i)=>"old-"+(num-1-i)));
  assert.deepEqual(await s.employeeTasks(scope.employee),before);assert.equal((await s.all("SELECT id FROM objects WHERE kind=?","matter:"+scope.employee)).length,0);
  return byLeaf;
 };
 const first=await reads();await s.close();s=await Store.open(path);assert.deepEqual(await reads(),first);
});
