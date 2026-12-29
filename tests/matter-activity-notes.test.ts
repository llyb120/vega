import {test} from "node:test";
import assert from "node:assert/strict";
import {activityPreview,publishedActivityNotes} from "../web/src/matter-activity-notes.js";

test("completed activity can read only an exact authenticated publication preview, not mutable draft fields",()=>{
 const draft={task:"b",status:"done",note:"private newest fourth draft",noteKind:"result",recordCount:1};
 const publication={task:"b",kind:"report",key:"third",version:"v3",at:3,text:"实际已发布第三版，金额十元。",newer:"v4-saved-original"};
 const other={task:"a",kind:"report",key:"other",version:"v9",at:9,text:"不属于此执行的报告"};
 const notes=publishedActivityNotes([other,publication]);
 assert.equal(activityPreview(draft,notes).note,publication.text);
 assert(!JSON.stringify(activityPreview(draft,notes)).includes("private newest"));
 assert.equal(activityPreview(draft,publishedActivityNotes([other])).note,undefined);
 assert.equal(activityPreview({...draft,status:"completed"},notes).note,publication.text);
 assert.equal(activityPreview({...draft,status:"failed"},notes).note,undefined);
});

test("newest report without an exact authorized summary never falls back to an older report or archive relationship",()=>{
 const older={task:"b",kind:"report",key:"older",version:"v1",at:1,text:"旧报告不可替代最新"};
 const latest={task:"b",kind:"report",key:"latest",version:"v2",at:2};
 for(const cards of [[older,latest],[latest,older],[older,{...latest,kind:"archive_report",text:"基于：旧任务"}],[older,{...latest,version:undefined,text:"no receipt"}]]){
  assert.equal(publishedActivityNotes(cards).has("b"),false);
 }
 const exact="实际发布陈述。".repeat(30)+"但不能确认附加条件。";
 const note=publishedActivityNotes([{...latest,text:exact}]);
 assert.equal(note.get("b"),exact,"never truncate a complete authenticated statement");
 assert.equal(activityPreview({task:"b",status:"running",note:"实际进展",noteKind:"progress"},note).note,"实际进展");
 assert.equal(activityPreview({task:"b",status:"running",note:"旧服务的原始草稿",noteKind:"result"},note).note,undefined);
});
