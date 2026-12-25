import {test} from "node:test";
import assert from "node:assert/strict";
import { effectiveDeliveryReviewMode, deliveryReviewLabel, deliveryReviewReasonText, isPendingDeliveryReview } from "../shared/delivery-review-mode";
import { deliveryVersionStatusTone, foldDeliveryVersionMessages, isFinalDeliveryVersionStatus, syncEntriesWithTaskVersions } from "../shared/delivery-version-history";
import { isRunningTask, isWaitingTask, needsAttention, taskLabel } from "../web/src/task-status.js";

test("existing enabled and disabled Bots keep behavior; smart mode requires explicit configuration",()=>{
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
  assert.equal(deliveryReviewReasonText(["program_proof","program_proof","private system prompt"]),"程序已核验本次结果的确定性证据");
});
const v={id:"dv-1",number:1,status:"reviewing" as const,deliveryReviewReason:["private_provisional"]};
const task={id:"t1",title:"报告",status:"review_paused",creatorId:"u1",chatSource:{session:"s1"},deliveryVersions:[v],deliveryReviewStatus:"pending_review",deliveryReviewReason:["private_provisional"]};
const fold=(tasks: any[],msgs:any[]=[],userId="u1")=>foldDeliveryVersionMessages(msgs,{taskById:Object.fromEntries(tasks.map(t=>[t.id,t])),reviewing:{session:"s1",userId}});
test("pending draft is active, not user attention or a completed delivery; exact version is audience scoped",()=>{
  assert.ok(isPendingDeliveryReview(task));
  assert.ok(isRunningTask(task)); assert.ok(!isWaitingTask(task)); assert.ok(!needsAttention(task));
  assert.equal(taskLabel(task),"后台复核中");
  const [row]=fold([task]); assert.equal(row.deliveryVersion.id,v.id); assert.equal(row.deliveryVersion.status,"reviewing");
  assert.equal(row.deliveryVersionStatus,undefined); assert.equal(row.deliveryReviewStatus,"pending_review"); assert.ok(!row.delivery);
  assert.match(row.deliveryVersionHistory[0].text,/未验收草稿/);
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
