import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../server/core/store";
import { chatHistory } from "../server/core/chat-page";
import { chatVersionIndex } from "../server/core/chat-version-index";
import { chatVersionKind, chatVersionKey, chatVersionPeer, foldChatVersionCards, finalChatNoticeBody, type ChatVersionEntry } from "../shared/chat-version-cards";
import { legacyUnderstandingNoticeId, requirementNoticeVersion } from "../server/core/requirement-alignment";
import { versionNotice } from "../server/core/delivery-versions";
import { formatDeliveryVersionHeading } from "../shared/delivery-version-history";
import { dialogRow } from "../server/core/bot-sharing";
import { dialogMessage } from "../web/src/dialog-timeline.js";
import type { Message } from "../server/core/store";
import type { Task } from "../server/core/employee";
type Row=Record<string,any>;
const revision=(seq:number,id:string,number:number,status:string,family="frame-A",taskId="task")=>({
  role:"assistant",seq,at:seq*100,text:"报告 "+id,topicTaskId:taskId,
  tasks:[{id:taskId,title:taskId,status:status==="final"||status==="accepted"?"done":"waiting"}],
  taskNoticeId:"notice-"+id,deliveryVersion:{id,number,status,revisionFamily:family},
  ...(status==="final"||status==="accepted"?{delivery:true,files:[{name:id+".txt",url:"/api/files/"+id}]}:{progress:true}),
});
const req=(seq:number,number:number,family="req-A",taskId="task")=>({
  role:"assistant",seq,at:seq*100,text:"需求 "+number,topicTaskId:taskId,tasks:[{id:taskId,title:taskId,status:"waiting"}],
  taskNoticeId:"req-"+seq,requirementNoticeVersion:{id:family+":"+number,family,number},
  progress:true,
});
const message=(seq:number,text:string)=>({role:"user",seq,at:seq*100,text});
test("display one latest-position card per exact family without changing normal rows or old file identity",()=>{
  const draft=revision(1,"a",1,"gaps");
  const final=revision(4,"b",2,"accepted");
  const current=revision(8,"c",3,"unavailable");
  const independent=revision(6,"another",4,"final","frame-B");
  const input=[draft,message(2,"ordinary"),req(3,1),final,message(5,"supplement"),independent,req(7,2),current,
    {...req(9,3,"req-B"),topicTaskId:"other",tasks:[{id:"other",title:"other"}]},
    {...revision(10,"foreign",4,"final"),author:{kind:"employee",id:"other"},topicTaskId:"other",tasks:[{id:"other",title:"other"}]},
    {...req(11,4),stepOutput:{label:"independent step",text:"keep"}}];
  const frozen=JSON.stringify(input);
  const out=foldChatVersionCards(input) as Row[];
  assert.deepEqual(out.map(r=>r.seq),[2,5,6,7,8,9,10,11]);
  assert.equal(JSON.stringify(input),frozen,"raw persisted history remains untouched");
  const card=out.find(r=>r.seq===8)!;
  assert.deepEqual(card.foldedSeqs,[1,4,8]);
  assert.deepEqual(card.chatVersionCard.entries.map((v:ChatVersionEntry)=>[v.id,v.status]),[["a","gaps"],["b","accepted"],["c","unavailable"]]);
  assert.equal(card.chatVersionCard.entries[1].media.files[0].url,"/api/files/b");
  assert.equal(card.chatVersionCard.latestId,"c");
  assert.equal(out.find(r=>r.seq===7)!.chatVersionCard.entries.length,2);
  assert.deepEqual(out.find(r=>r.seq===6),independent);
  assert.equal(out.find(r=>r.seq===11)!.stepOutput.label,"independent step");
});
test("legacy folding needs exact immutable id overlap, not similar prose, shared task id, or unrelated frame",()=>{
  const old={...revision(1,"old",1,"gaps",""),deliveryVersionHistory:[{id:"old",number:1,status:"gaps",text:"old"},{id:"same",number:2,status:"draft",text:"same"}]};
  const accepted=revision(3,"same",2,"final","");
  const unrelated=revision(5,"none",3,"final","");
  const out=foldChatVersionCards([old,message(2,"keep"),accepted,message(4,"keep too"),unrelated]) as Row[];
  assert.deepEqual(out.map(r=>r.seq),[2,3,4,5]);
  assert.deepEqual(out[1].chatVersionCard.entries.map((v:ChatVersionEntry)=>v.id),["old","same"]);
  assert.equal(out.at(-1)?.chatVersionCard,undefined);
  assert.equal(chatVersionKind({...req(6,1),stepOutput:{label:"not a pure version"}}),undefined);
});
test("SQLite authorized peer index crosses raw page boundaries, preserves cursors and only exact source history",async t=>{
  const tmp=await mkdtemp(join(tmpdir(),"vega-chat-version-index-"));
  const store=await Store.open(join(tmp,"test.sqlite"));t.after(async()=>{await store.close();await rm(tmp,{recursive:true,force:true});});
  const room=await store.newSession({employeeId:"e",ownerId:"owner"});
  const foreign=await store.newSession({employeeId:"e",ownerId:"owner",botUserId:"other"});
  const task={id:"task",employeeId:"e",owner:{token:"owner",name:"owner"},createdAt:1,text:"test",status:"waiting",
    workSession:"work",revision:2,chatSource:{session:room.id,seq:1}} as unknown as Task;
  const version=(number:number,revision:number)=>({version:number,revision,at:100*number,goal:"goal "+number,acceptance:"accept "+number,counterexample:"no "+number,finding:"finding "+number});
  const one=version(1,1),two=version(2,2);
  task.requirementHistory=[one,two];
  task.deliveryVersions=[{id:"a",number:1,status:"accepted",revisionFamily:"frame-A",chars:1,at:1},
    {id:"b",number:2,status:"final",revisionFamily:"frame-A",chars:1,at:2},
    {id:"c",number:3,status:"unavailable",revisionFamily:"frame-A",chars:1,at:3},
    {id:"different",number:4,status:"final",revisionFamily:"frame-B",chars:1,at:4}];
  await store.putEmployeeTask("e","task",true,1,JSON.stringify(task));
  // Legacy requirement row is matched by exact host fingerprint, not heading.
  await store.append(room.id,{...req(1,1),requirementNoticeVersion:undefined,taskNoticeId:legacyUnderstandingNoticeId("e",task,one),text:"**需求理解 · V1**\n\nold insight"} as Message);
  await store.append(room.id,message(2,"normal") as Message);
  await store.append(room.id,{...req(3,2),requirementNoticeVersion:requirementNoticeVersion("e",task,two),text:"new insight"} as Message);
  await store.append(room.id,revision(4,"a",1,"accepted") as Message);
  await store.append(room.id,message(5,"between") as Message);
  await store.append(room.id,revision(6,"c",3,"unavailable") as Message);
  await store.append(room.id,{...req(7,3),requirementNoticeVersion:undefined,text:"**需求理解 · V3**\n\nnot a real version",taskNoticeId:"unmatched"} as Message);
  await store.append(foreign.id,{...revision(1,"foreign-private",99,"final"),text:"FOREIGN SECRET"} as Message);
  const page1=await chatHistory(store,room.id,new URLSearchParams("limit=2"));
  const indexed1=await chatVersionIndex(store,room.id,page1.messages);
  assert.deepEqual(indexed1.map(r=>r.seq),[6,7]);assert.equal(page1.hasMore,true);
  const current=foldChatVersionCards(indexed1) as Row[];
  assert.deepEqual(current.map(r=>r.seq),[6,7]);
  assert.deepEqual(current[0].chatVersionCard.entries.map((v:ChatVersionEntry)=>[v.id,v.status]),[["a","accepted"],["b","final"],["c","unavailable"]]);
  assert.equal(current[0].chatVersionCard.entries.find((v:ChatVersionEntry)=>v.id==="b").manifestOnly,true);
  assert(!JSON.stringify(indexed1).includes("FOREIGN SECRET"));
  const older=await chatHistory(store,room.id,new URLSearchParams("before=6&limit=5"));
  const indexed2=await chatVersionIndex(store,room.id,older.messages);
  assert.deepEqual(indexed2.map(r=>r.seq),[1,2,3,4,5]);
  const all=foldChatVersionCards([...indexed2,...indexed1]) as Row[];
  assert.deepEqual(all.map(r=>r.seq),[2,3,5,6,7]);
  assert.deepEqual(all.find(r=>r.seq===3)?.chatVersionCard.entries.map((v:ChatVersionEntry)=>v.number),[1,2]);
  assert.equal(all.find(r=>r.seq===7)?.chatVersionCard,undefined,"forged heading doesn't become a host version");
  assert.equal((await store.messages(room.id)).length,7);
  assert.equal((await store.messages(room.id)).some(r=>r.chatVersionPeers),false);
  // A restricted topic/archive projection cannot expose sibling or foreign rows.
  const exactSubset=await chatVersionIndex(store,room.id,[older.messages[3]],[older.messages[3]]);
  assert(!JSON.stringify(exactSubset).includes("报告 c"));
  assert.equal((foldChatVersionCards(exactSubset) as Row[])[0].seq,4);
  const whitelist=await chatVersionIndex(store,room.id,[older.messages[3]],undefined,new Set([4]));
  assert(!JSON.stringify(whitelist).includes("报告 c"));
});
test("read-only experience uses opaque source scopes and cannot regain old actions",()=>{
  const old={...req(1,1),decisionSeq:11,delivery:true,progress:false} as Message;
  const latest={...req(3,2),decisionSeq:22,delivery:true,progress:false,chatVersionPeers:[chatVersionPeer(old)!]} as Message;
  const a=dialogMessage(dialogRow(old,"same label","room-a")[0]);
  const b=dialogMessage(dialogRow(latest,"same label","room-a")[0]);
  const other=dialogMessage(dialogRow(old,"same label","room-b")[0]);
  const cards=foldChatVersionCards([a,other,b]) as Row[];
  assert.equal(cards.length,2);
  assert.equal(cards[1].chatVersionCard.entries.length,2);
  assert.equal(cards[1].seq,undefined,"archive seq must not become a live cursor");
  assert.equal(cards[1].decisionSeq,undefined);
  assert(!JSON.stringify(cards).includes('"decisionSeq"'));
  assert.notEqual(chatVersionKey(a),chatVersionKey(other));
});

test("same-row immutable revision upserts display after the intervening user without changing source sequence",()=>{
  const current={...revision(1,"updated",2,"final"),updatedAt:500,
    chatVersionManifest:[{id:"initial",number:1,status:"accepted",revisionFamily:"frame-A"}]};
  const raw=[current,message(2,"用户补充"),message(3,"中途另外一句")];
  const projected=foldChatVersionCards(raw) as Row[];
  assert.deepEqual(projected.map(r=>r.seq),[2,3,1]);
  assert.equal(projected.at(-1)?.at,500);
  assert.equal(projected.at(-1)?.chatVersionCard.latestId,"updated");
  assert.deepEqual(projected.at(-1)?.foldedSeqs,[1]);
  assert.equal(raw[0].at,100);
  assert.equal(raw[0].seq,1);
  assert.deepEqual(foldChatVersionCards([{...revision(1,"only",1,"final"),updatedAt:500},raw[1]]).map(r=>r.seq),[1,2],"status-only update is not a new revision");
  assert.deepEqual(foldChatVersionCards([{...current,deliveryVersion:{...current.deliveryVersion,revisionFamily:""},chatVersionManifest:undefined},raw[1]]).map(r=>r.seq),[1,2],"unbound legacy notice is not moved");
});

test("strip one exact real terminal versionNotice banner without deleting authored titles",()=>{
  for(const status of ["final","accepted","unverified","skipped_by_setting"] as const){
    for(const number of [1,2]){
      const v={id:"v"+number,number,status,revisionFamily:"frame-A"};
      const authored="**"+formatDeliveryVersionHeading(number,status)+"**\n\n真实作者标题后正文";
      const actual=versionNotice(authored,v).text;
      assert.equal(finalChatNoticeBody(actual,v),authored,status+" V"+number);
      const different="**第 99 版 · 真实标题**\n\n正文";
      assert.equal(finalChatNoticeBody(different,v),different);
      const row={...revision(3,v.id,number,status),delivery:true,...versionNotice(authored,v)};
      const earlier=revision(1,"a",Math.max(1,number-1),"gaps");
      // A real final raw message must contribute a cleaned immutable entry,
      // while authored titles stay in its historical card content.
      const card=(foldChatVersionCards([earlier,row]) as Row[]).at(-1)!;
      assert.equal(card.chatVersionCard.entries.find((e:ChatVersionEntry)=>e.id===v.id).text,authored);
    }
  }
});

test("archive old page retains exact V1/V2 authored headings beside the latest peer",()=>{
  for(const number of [1,2]){
    const v={id:"archive-old-"+number,number,status:"final" as const,revisionFamily:"archive-lineage"};
    const next={id:"archive-new-"+number,number:number+1,status:"final" as const,revisionFamily:v.revisionFamily};
    const authored="**"+formatDeliveryVersionHeading(number,v.status)+"**\n\n真实作者标题后正文";
    const old={...revision(1,v.id,number,v.status,v.revisionFamily),delivery:true,...versionNotice(authored,v)} as Message;
    const latest={...revision(3,next.id,next.number,next.status,next.revisionFamily),delivery:true,...versionNotice("新版真实结论",next)} as Message;
    const oldPage=dialogMessage(dialogRow({...old,chatVersionPeers:[chatVersionPeer(old)!,chatVersionPeer(latest)!]},"同名房间","exact-scope")[0]);
    assert.equal(Object.hasOwn(oldPage,"delivery"),false,"archive uses its read-only projected delivery marker");
    assert.equal(oldPage.archiveRow.delivery,true);
    const projected=foldChatVersionCards([oldPage]) as Row[];
    assert.equal(projected.length,1);
    const card=projected[0].chatVersionCard;
    assert.equal(card.latestId,next.id);
    assert.equal(card.entries.find((e:ChatVersionEntry)=>e.id===v.id).text,authored,"real authored title must survive old-page normalization");
    assert.equal(card.entries.find((e:ChatVersionEntry)=>e.id===next.id).text,"新版真实结论");
    assert.equal(projected[0].seq,undefined,"read-only archive never becomes a live message cursor");
  }
});

test("adaptive terminal statuses preserve exact reasons and stale provisional state cannot replace a final peer",()=>{
  const make=(seq:number,id:string,n:number,status:"reviewing"|"program_validated"|"skipped_low_risk"|"final",reason?:string[])=>{
    const ref={id,number:n,status,revisionFamily:"frame-A",...(reason&&{deliveryReviewReason:reason})};
    const content="整版正文 "+id+"\n\n**下一步**：保留真实限制。";
    return {...revision(seq,id,n,status),...versionNotice(content,ref),delivery:status!=="reviewing",
      ...(status==="reviewing"&&{deliveryReviewStatus:"pending_review",deliveryReviewReason:reason})};
  };
  const pending=make(1,"pending",1,"reviewing",["private_provisional"]),program=make(3,"program",2,"program_validated",["program_proof"]),
    low=make(5,"low",3,"skipped_low_risk",["low_risk_text"]);
  const result=foldChatVersionCards([{...low,chatVersionPeers:[chatVersionPeer(pending),chatVersionPeer(program),chatVersionPeer(low)]}]) as Row[];
  assert.equal(result.length,1);
  const versions=result[0].chatVersionCard.entries as ChatVersionEntry[];
  assert.deepEqual(versions.map(v=>[v.status,v.deliveryReviewReason]),[["reviewing",["private_provisional"]],["program_validated",["program_proof"]],["skipped_low_risk",["low_risk_text"]]]);
  assert.match(versions[1]!.text,/^整版正文 program/);assert.match(versions[2]!.text,/\*\*下一步\*\*/);
  // Same immutable ID transitions from pending to final in a rerender, and
  // a delayed old peer cannot restore private/pending reasons or status.
  const delivered=make(7,"pending",1,"final");
  const next=foldChatVersionCards([{...delivered,chatVersionPeers:[chatVersionPeer(pending),chatVersionPeer(delivered)]}]) as Row[];
  const settled=next[0].chatVersionCard?.entries?.find((v:ChatVersionEntry)=>v.id==="pending")||next[0].deliveryVersion;
  assert.equal(settled.status,"final");assert(!settled.deliveryReviewReason?.includes("private_provisional"));
});
test("owner-only adaptive drafts never enter another shared chat's peer index, including forged number and nested history",async t=>{
  const store=await Store.open(":memory:");t.after(()=>store.close());
  const owner=await store.newSession({employeeId:"e",ownerId:"owner"});
  const member=await store.newSession({employeeId:"e",ownerId:"owner",botUserId:"other"});
  const draft={id:"private-owner",number:1,status:"reviewing",revisionFamily:"frame-A",ownerOnly:"owner",chars:100,at:1,deliveryReviewReason:["private_provisional"],verificationVideos:[{index:0,digest:"a".repeat(64),sourceUrl:"/api/files/employees/e/task/media/verification-"+"a".repeat(64)+".mp4",size:1024}]};
  const delivered={id:"public",number:2,status:"program_validated",revisionFamily:"frame-A",chars:100,at:2,deliveryReviewReason:["program_proof"],verificationVideos:[{index:0,digest:"b".repeat(64),sourceUrl:"/api/files/employees/e/task/media/verification-"+"b".repeat(64)+".mp4",size:1024}]};
  const task={id:"task",owner:{token:"",name:"owner"},chatSource:{session:owner.id,seq:1},createdAt:1,text:"synthetic",status:"done",deliveryVersions:[draft,delivered]} as unknown as Task;
  await store.putEmployeeTask("e","task",true,1,JSON.stringify(task));
  const privateRow={...revision(1,draft.id,1,"reviewing"),text:"PRIVATE_OWNER_FIXTURE",delivery:false,progress:true,deliveryReviewStatus:"pending_review",deliveryReviewReason:draft.deliveryReviewReason};
  await store.append(owner.id,privateRow as Message);
  await store.append(owner.id,revision(2,delivered.id,2,delivered.status) as Message);
  const ownerRows=await store.messages(owner.id);
  const exactOwner=await chatVersionIndex(store,owner.id,ownerRows);
  assert(JSON.stringify(exactOwner).includes("PRIVATE_OWNER_FIXTURE"));
  // Inject an impossible accidental peer into a synthetic member's exact
  // source set to prove the index itself fails closed, not just dispatch.
  await store.append(member.id,{...privateRow,deliveryVersion:{...privateRow.deliveryVersion,number:999}} as Message);
  const publicRow={...revision(2,delivered.id,2,delivered.status),text:"PUBLIC_RESULT",delivery:true,
    deliveryVersionHistory:[{...draft,text:"PRIVATE_OWNER_NESTED_FIXTURE"},{...delivered,text:"PUBLIC_RESULT"}]};
  await store.append(member.id,publicRow as unknown as Message);
  const memberRows=await store.messages(member.id);
  const indexed=await chatVersionIndex(store,member.id,memberRows);
  assert.equal(indexed.length,1);
  assert(!JSON.stringify(indexed).includes("PRIVATE_OWNER"));
  assert(!JSON.stringify(indexed).includes("private-owner"));
  assert(!JSON.stringify(indexed).includes("private_provisional"));assert(!JSON.stringify(indexed).includes("a".repeat(64)));
  assert.equal(indexed[0]!.deliveryVersion?.status,"program_validated");
  assert.deepEqual(indexed[0]!.deliveryVersion?.deliveryReviewReason,["program_proof"]);assert.equal(indexed[0]!.deliveryVersion?.verificationVideos?.[0]?.digest,"b".repeat(64));
});

test("out-of-order same-ID final and provisional receipts retain exact final body, next action, files, seq and latest anchor",()=>{
  const pendingRef={id:"same",number:1,status:"reviewing" as const,revisionFamily:"frame-A",deliveryReviewReason:["private_provisional"]};
  const deliveredRef={...pendingRef,status:"final" as const,deliveryReviewReason:undefined};
  const latestRef={id:"next",number:2,status:"program_validated" as const,revisionFamily:"frame-A",deliveryReviewReason:["program_proof"]};
  const privateText="PRIVATE_PROVISIONAL_STALE_TEXT",finalText="FINAL SUMMARY\n\n**下一步**：FINAL NEXT";
  const stale={...revision(17,"same",1,"reviewing"),...versionNotice(privateText,pendingRef),updatedAt:9999,delivery:false,progress:true,
    files:[{name:"private-stale.txt",url:"/api/files/private-stale.txt",size:1}]};
  const final={...revision(7,"same",1,"final"),...versionNotice(finalText,deliveredRef),updatedAt:1050,delivery:true,
    files:[{name:"exact-final.txt",url:"/api/files/exact-final.txt",size:12}]};
  const latest={...revision(20,"next",2,"program_validated"),...versionNotice("NEWEST",latestRef),delivery:true};
  const check=(e:ChatVersionEntry)=>{
    assert.equal(e.status,"final");assert.equal(e.text,finalText);assert.equal(e.seq,7);
    assert.equal(e.media?.files?.[0]?.name,"exact-final.txt");assert(!e.deliveryReviewReason?.includes("private_provisional"));
  };
  for(const peers of [[chatVersionPeer(final),chatVersionPeer(stale)],[chatVersionPeer(stale),chatVersionPeer(final)]]){
    const rows=foldChatVersionCards([{...latest,chatVersionPeers:peers}]) as Row[];
    assert.equal(rows.length,1);assert.equal(rows[0].seq,20);
    check(rows[0].chatVersionCard.entries.find((v:ChatVersionEntry)=>v.id==="same"));
    assert(!JSON.stringify(rows[0].chatVersionCard).includes(privateText));
  }
  // A terminal notice that intentionally has no attachments must not inherit
  // provisional files simply because the new entry omitted media.
  const noFiles={...final,files:[]};
  for(const peers of [[chatVersionPeer(noFiles),chatVersionPeer(stale)],[chatVersionPeer(stale),chatVersionPeer(noFiles)]]){
    const rows=foldChatVersionCards([{...latest,chatVersionPeers:peers}]) as Row[];
    const e=rows[0].chatVersionCard.entries.find((v:ChatVersionEntry)=>v.id==="same");
    assert.equal(e.text,finalText);assert.equal(e.status,"final");assert.equal(e.seq,7);assert(!e.media?.files?.length);
  }
  // Only a confirmed immutable final manifest is available. Show no stale
  // draft body or file as final; the exact version can be retrieved by ID.
  const manifest=foldChatVersionCards([{...stale,chatVersionManifest:[deliveredRef]}]) as Row[];
  assert.equal(manifest.length,1);
  assert.equal(manifest[0].chatVersionCard.entries[0].status,"final");
  assert.equal(manifest[0].chatVersionCard.entries[0].manifestOnly,true);
  assert.equal(manifest[0].chatVersionCard.entries[0].text,"");
  assert.equal(manifest[0].chatVersionPeerOnly,true);assert(!manifest[0].files?.length);
  // Only a stale cached row is loaded. A later-updated nonterminal peer
  // may neither become the card's anchor nor supply its top-level files.
  for(const seq of [7,17]){
    const page=foldChatVersionCards([{...stale,seq,chatVersionPeers:[chatVersionPeer(final)]}]) as Row[];
    assert.equal(page.length,1);assert.equal(page[0].seq,7);assert.equal(page[0].deliveryVersion.status,"final");
    assert.equal(page[0].chatVersionPeerOnly,true);assert(!page[0].files?.length);
    check(page[0].chatVersionCard.entries[0]);
  }
  // In-place terminal row can still carry a cached same-ID draft history.
  // Its actual final notice, not that stale history, defines the canonical body.
  const finalWithHistory={...final,deliveryVersionHistory:[{...pendingRef,text:privateText,seq:17}]};
  const history=foldChatVersionCards([{...latest,chatVersionPeers:[chatVersionPeer(finalWithHistory)]}]) as Row[];
  check(history[0].chatVersionCard.entries.find((v:ChatVersionEntry)=>v.id==="same"));
});

test("exact version video manifests and file metadata survive authorized peers, with no substitution from a later revision",()=>{
  const video=(n:number)=>{
    const digest=String(n).repeat(64),sourceUrl="/api/files/employees/e/task/media/verification-"+digest+".mp4";
    const verificationMedia={sourceUrl,digest,size:1024,frame:"frame-A",durationSec:1};
    const row=revision(n*10,"video"+n,n,"final");
    return {...row,deliveryVersion:{...row.deliveryVersion,verificationVideos:[{index:0,sourceUrl,digest,size:1024}]},
      files:[{name:"verification-"+digest+".mp4",url:"/api/files/employees/e/task/deliverables/del-"+n+"/verification-"+digest+".mp4",size:1024,verificationMedia:{...verificationMedia,privateFixture:"never project"}}]};
  };
  const old=video(1),latest=video(2),peer=chatVersionPeer(old)!;
  assert.deepEqual(peer.deliveryVersion!.verificationVideos,old.deliveryVersion.verificationVideos);
  assert.equal(peer.media!.files![0].verificationMedia.digest,"1".repeat(64));
  assert.equal((peer.media!.files![0].verificationMedia as Row).privateFixture,undefined);
  const rows=foldChatVersionCards([{...latest,chatVersionPeers:[peer,chatVersionPeer(latest)]}]) as Row[];
  assert.equal(rows.length,1);
  const entries=rows[0].chatVersionCard.entries as ChatVersionEntry[];
  assert.deepEqual(entries.map(v=>[v.id,v.verificationVideos?.[0].digest]),[["video1","1".repeat(64)],["video2","2".repeat(64)]]);
  assert.equal(entries[0]!.media!.files![0].verificationMedia.digest,"1".repeat(64));
});
