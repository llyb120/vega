import {test} from "node:test";
import assert from "node:assert/strict";
import { effectiveDeliveryReviewMode, deliveryReviewLabel, deliveryReviewReasonText, isPendingDeliveryReview, displayDeliveryReviewLabel } from "../shared/delivery-review-mode";
import { deliveryVersionStatusTone, foldDeliveryVersionMessages, isFinalDeliveryVersionStatus, syncEntriesWithTaskVersions } from "../shared/delivery-version-history";
import { isRunningTask, isWaitingTask, needsAttention, taskLabel } from "../web/src/task-status.js";

test("historical modes and raw receipt labels remain decodable; new host terminal state is not semantic PASS",()=>{
  assert.equal(effectiveDeliveryReviewMode({}),"off");
  assert.equal(effectiveDeliveryReviewMode({deliveryReviewEnabled:true}),"strict");
  assert.equal(effectiveDeliveryReviewMode({deliveryReviewEnabled:false}),"off");
  assert.equal(effectiveDeliveryReviewMode({deliveryReviewEnabled:true,deliveryReviewMode:"auto"}),"auto");
  assert.equal(effectiveDeliveryReviewMode({deliveryReviewMode:"unknown"}),"off");
  assert.match(deliveryReviewLabel("program_validated"),/未调用 AI/);
  assert.match(deliveryReviewLabel("skipped_low_risk"),/未进行 AI/);
  assert.equal(deliveryVersionStatusTone("program_validated"),"info");
  assert.equal(deliveryVersionStatusTone("skipped_low_risk"),"warn");
  assert.ok(isFinalDeliveryVersionStatus("program_validated"));
  assert.ok(isFinalDeliveryVersionStatus("skipped_low_risk"));
  assert.ok(isFinalDeliveryVersionStatus("host_checked"));
  assert.ok(isFinalDeliveryVersionStatus("host_partial"));
  assert.equal(deliveryReviewLabel("host_checked"),"未进行语义复核");
  assert.equal(deliveryVersionStatusTone("host_checked"),"info");
  assert.match(displayDeliveryReviewLabel("pending_review"),/历史复核已停用/);
  assert.equal(deliveryReviewReasonText(["program_proof","program_proof","private system prompt"]),"程序已核验本次结果的确定性证据");
});
const v={id:"dv-1",number:1,status:"reviewing" as const,deliveryReviewReason:["private_provisional"]};
const task={id:"t1",title:"报告",status:"review_paused",creatorId:"u1",chatSource:{session:"s1"},deliveryVersions:[v],deliveryReviewStatus:"pending_review",deliveryReviewReason:["private_provisional"]};
const fold=(tasks: any[],msgs:any[]=[],userId="u1")=>foldDeliveryVersionMessages(msgs,{taskById:Object.fromEntries(tasks.map(t=>[t.id,t])),reviewing:{session:"s1",userId}});
test("historic unfinished draft is not active or completed; exact version remains audience scoped",()=>{
  assert.ok(isPendingDeliveryReview(task));
  assert.ok(!isRunningTask(task)); assert.ok(isWaitingTask(task)); assert.ok(!needsAttention(task));
  assert.equal(taskLabel(task),"历史稿未验收");
  const [row]=fold([task]); assert.equal(row.deliveryVersion.id,v.id); assert.equal(row.deliveryVersion.status,"reviewing");
  assert.equal(row.deliveryVersionStatus,undefined); assert.equal(row.deliveryReviewStatus,"pending_review"); assert.ok(!row.delivery);
  assert.match(row.deliveryVersionHistory[0].text,/历史报告草稿已保留/);
  assert.deepEqual(row.deliveryVersionHistory[0].deliveryReviewReason,["private_provisional"]);
  assert.equal(fold([task],[],"outsider").length,0);
  assert.equal(fold([{...task,deliveryVersions:[{...v,status:"unavailable"}]}]).length,0);
  assert.equal(fold([{...task,supplementPending:true}]).length,0);
  assert.equal(taskLabel({...task,deliveryReviewStatus:"review_unavailable"}),"核查暂停");
});
test("late task refresh cannot resurrect a delivered report as pending",()=>{
  const final={...v,status:"program_validated" as const,deliveryReviewReason:["program_proof"]};
  const msg={role:"assistant",topicTaskId:task.id,delivery:true,deliveryVersion:final,text:"程序校验结果"};
  assert.equal(fold([task],[msg]).length,1);
  const [entry]=syncEntriesWithTaskVersions([{...final,text:"程序校验结果"}],[v]);
  assert.equal(entry.status,"program_validated");
  assert.deepEqual(entry.deliveryReviewReason,["program_proof"]);
});

import { normalizeLegacyConfig, sceneModelRows } from "../server/core/config";
import { USER_SCENE_KEYS } from "../shared/user-config";
import { sharedTask } from "../server/core/bot-sharing";
test("retired scene keys cannot reenter active configuration through old full payloads",()=>{
  const config:any={model:"",provider:{a:{models:{x:{name:"a"}}}},scenes:{lightweight:["a/x"],planner:["a/x"],verifier:["a/x"],audit:["old/missing"],audit_backup:["old/obsolete"],coding:["a/x"]}};
  assert.deepEqual(sceneModelRows(config,"audit"),[]);
  assert.deepEqual(sceneModelRows(config,"audit_backup"),[]);
  normalizeLegacyConfig(config);
  assert.deepEqual(Object.keys(config.scenes),["lightweight","planner","verifier","coding"]);
  assert.equal(config.scenes.verifier[0],"a/x");
  assert.ok(!USER_SCENE_KEYS.some(key=>String(key)==="audit"||String(key)==="audit_backup"));
});
test("host facts stay on their exact immutable version and private draft facts cannot leak into shared projection",()=>{
  const proof=(id:string):any=>({kind:"host_checked",semantic:"not_performed",factsVersion:1,scope:"registered",counts:{pending:0,observed:0,condition_met:1,failed:0,unknown:0,waived:0},requiredCount:1,facts:[{id,label:"SYNTHETIC FACT "+id,state:"condition_met",proofRef:"proof-"+id}],omittedCount:0,digest:id});
  const old={id:"old",number:1,status:"final" as const,text:"old independent review"};
  const latest={id:"new",number:2,status:"host_checked" as const,text:"new receipt",hostAcceptance:proof("new")};
  const [a,b]=syncEntriesWithTaskVersions([old,latest],[old,latest]);
  assert.equal(a.hostAcceptance,undefined); assert.equal(b.hostAcceptance?.digest,"new");
  const publicVersion={...latest,hostAcceptance:proof("public")};
  const projected=sharedTask({id:"t",status:"waiting",deliveryVersions:[publicVersion,{...latest,id:"private",ownerOnly:"owner",hostAcceptance:proof("private")}],hostAcceptance:proof("private")},true);
  assert.equal(projected.hostAcceptance,undefined);
  assert.deepEqual(projected.deliveryVersions.map((v:any)=>v.id),["new"]);
  assert.equal(projected.deliveryVersions[0].hostAcceptance.digest,"public");
});

import { flowCallStages } from "../web/src/stage-flow.js";
test("unfinished historical audit group stays inspectable without any running semantic review; coding verifier remains live",()=>{
  const flow:any={calls:[{id:"a",role:"audit",reviewGroupId:"old",reviewGroupKind:"delivery",anchor:1,at:1,status:"running"},
    {id:"b",role:"audit",reviewGroupId:"old",reviewGroupKind:"delivery",anchor:1,at:2,status:"returned",endedAt:3},
    {id:"v",role:"verifier",anchor:2,at:4,status:"running"}],reviewGroups:{old:{id:"old",kind:"delivery",at:1,status:"running",verdict:"running"}}};
  const stages=flowCallStages(flow);const history=stages.find((s:any)=>s.reviewGroup);
  assert.equal(history.status,"idle");assert.equal(history.callStatus,"no_result");
  assert.deepEqual(history.reviewMembers.map((x:any)=>x.callId),["a","b"]);
  assert.equal(history.callVerdict,"unknown");
  assert.equal(stages.find((s:any)=>s.callId==="v").status,"running");
  assert.equal(flow.calls[0].status,"running","original stored evidence remains unchanged");
});

import { defaultQuickActions } from "../shared/task-assist";
test("cached historic review retry becomes host retry; user choices and independent verification keep exact commands",()=>{
  const assist:any={reviewDraft:true,quickActions:[{label:"重试复核",reply:"重试复核",tone:"primary"},{label:"修改回复",reply:"修改回复"},{label:"继续补证",reply:"继续补证"},{label:"重新核查",reply:"重新核查"}]};
  assert.deepEqual(defaultQuickActions(assist).map(a=>a.reply),["重新校验原稿","修改回复","继续补证","重新核查"]);
  assert.equal(assist.quickActions[0].reply,"重试复核");
  assert.equal(defaultQuickActions({...assist,reviewDraft:false})[0].reply,"重试复核");
});
