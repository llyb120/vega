import {test} from "node:test";
import assert from "node:assert/strict";
import { deliveryRevisionRows, deliveryRevisionSize, foldDeliveryVersionMessages, type DeliveryVersionStatus } from "../shared/delivery-version-history";
const v=(number:number,status:DeliveryVersionStatus,deliverableId?:string,revisionFamily:string|undefined="report-frame")=>({id:"v"+number,number,status,deliverableId,revisionFamily});
test("newer draft must not hide most recent approved or separately delivered reports",()=>{
  const rows=deliveryRevisionRows([v(1,"draft"),v(2,"final"),v(3,"gaps","diagram"),v(4,"reviewing")]);
  assert.deepEqual(rows.map(r=>[r.version.number,r.historical,r.previous?.number,r.label]),[[4,false,2,"最新版"],[3,false,undefined,"最新版"],[2,false,1,"最近已交付"],[1,true,undefined,"历史版本 · 已被 V4 替代"]]);
  assert.deepEqual(deliveryRevisionRows([v(1,"final"),v(2,"unverified"),v(3,"gaps")]).map(r=>r.label),["最新版","最近已交付","最近已确认交付"]);
  assert.equal(deliveryRevisionRows([v(1,"draft"),v(4,"draft")])[0].previous,null);
});
test("legacy report size and scope are never inferred",()=>{
 const legacy=(n:number)=>({...v(n,"draft"),revisionFamily:undefined});
 const rows=deliveryRevisionRows([legacy(1),legacy(2),v(3,"draft",undefined,"old"),v(4,"final",undefined,"old"),v(5,"draft",undefined,"new"),v(6,"final",undefined,"new")]);
 assert.deepEqual(rows.map(r=>[r.version.number,r.historical,r.previous?.number]),[[6,false,5],[5,true,undefined],[4,false,3],[3,true,undefined],[2,false,undefined],[1,false,undefined]]);
 assert.match(deliveryRevisionSize({chars:2020}),/^快照/);assert.equal(deliveryRevisionSize({bodyChars:0,chars:100}),"无独立正文 · 快照 100 字符");
 assert.equal(deliveryRevisionSize({bodyChars:0,chars:0}),"无独立正文 · 快照 0 字符");
 assert.equal(deliveryRevisionSize({bodyChars:0}),"无独立正文");
 assert.equal(deliveryRevisionSize({bodyChars:7,chars:100}),"正文 7 字符");
});
test("chat projection preserves exact identified report lineage and old distinct notice scopes",()=>{
 const versions=[v(1,"draft",undefined,"a"),v(2,"gaps",undefined,"a"),v(3,"draft",undefined,"b"),{...v(4,"draft"),revisionFamily:undefined},v(5,"draft",undefined,"b"),{...v(6,"draft"),revisionFamily:undefined}];
 const messages=versions.map((deliveryVersion,i)=>({role:"assistant",topicTaskId:"t",progress:true,text:"report",seq:i+1,deliveryVersion,...(!deliveryVersion.revisionFamily&&{taskNoticeId:"old"+i})}));
 const folded=foldDeliveryVersionMessages(messages) as any[];
 assert.deepEqual(folded.map(m=>m.deliveryVersionHistory.map((e:any)=>e.number)),[[1,2],[3,5],[4],[6]]);
 assert.deepEqual(folded.map(m=>m.deliveryVersion.revisionFamily),["a","b",undefined,undefined]);
 assert.deepEqual(foldDeliveryVersionMessages(folded),folded);
});
