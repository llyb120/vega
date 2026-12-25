import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/core/store';
import { Engine } from '../server/core/engine';
import { Catalog } from '../server/core/catalog';
import { Chrome } from '../server/core/chrome';
import { ChromeBridge } from '../server/core/chrome-bridge';
import { Subscriptions } from '../server/core/subscriptions';
import { classifyAdaptiveReview, typedReceiptReport, ADAPTIVE_REVIEW_KIND } from '../server/core/adaptive-delivery-review';
import { completionSummary } from '../server/core/public-tools';
import { fixturePacket, fixtureReview } from './model-text-fixture';
import {loadRevisionBase,readDeliveryVersion,readReviewRetryProposal} from '../server/core/delivery-versions';
import {effectiveDeliveryReviewMode} from '../shared/delivery-review-mode';
import {changeShare,botAlerts,sharedTask} from '../server/core/bot-sharing';
import {readFlowCalls} from '../server/core/flow-calls';
import {readFlowCallDetail} from '../server/core/flow-audit';

const typed='VEGA_REPORT_V1 {"path":"sample.json","fields":["count","unit"]}';
const base:any={id:'t',text:typed,workKind:'general',status:'running',owner:{token:''}};
const row=(text:string, path='sample.json', seq=2):any[]=>[{role:'assistant',seq:seq-1,calls:[{id:'read',name:'read',arguments:{path}}]}, {role:'tool',seq,callId:'read',name:'read',text}];
const data=row('1|{"count":7,"unit":"item"}');
const proposal={summary:'count: 7\nunit: "item"',body:'',evidence:'main#2',files:[],waived:[]};
const classify=(patch:any={}, _task:any={})=>classifyAdaptiveReview({mode:'auto',task:{...base,..._task},proposal,rows:data,userText:typed,privateOwner:true,codingDesign:false,canDefer:true,...patch});
test('automatic proof needs actual exact receipt, original contract and exact renderer, not self-rating or receipt existence',()=>{
  assert.equal(effectiveDeliveryReviewMode({deliveryReviewEnabled:false}),'off');assert.equal(effectiveDeliveryReviewMode({}),'off');assert.equal(effectiveDeliveryReviewMode({deliveryReviewMode:'auto',deliveryReviewEnabled:false}),'auto');assert.equal(effectiveDeliveryReviewMode({deliveryReviewMode:'strict',deliveryReviewEnabled:false}),'strict');
  assert.equal(classify().status,'program_validated'); assert.equal(classify({mode:'strict'}).route,'strict');
  assert.equal(classify({mode:'off'}).status,'skipped_by_setting');
  for(const patch of [{proposal:{...proposal,summary:'count: 8\nunit: "item"'}},{proposal:{...proposal,evidence:'main#2 and all checks verified'}},
      {rows:row('1|{"count":7,"unit":"item"}', 'wrong.json')},{rows:row('1|{"count":7,"unit":"item"}\n[more]')},
      {rows:[...data,{role:'assistant',seq:3,calls:[{name:'bash',id:'x',arguments:{command:'synthetic'}}]}]},
      {rows:[...data,{role:'tool',name:'read',seq:3,text:'fabricated',callId:'read'}]}, {userText:'Get metrics'}, {privateOwner:false}, {priorRisk:true}, {codingDesign:true}]) assert.equal(classify(patch).route,'strict',JSON.stringify(patch));
  assert.equal(classify({}, {deliveryObjection:{}}).route,'strict');
  assert.equal(classify({}, {cycleBoundarySeq:2}).route,'strict');
  assert.equal(typedReceiptReport(typed,base,row('1|{"count":7,"unit":"item","unrequested":0}')),undefined);
});
test('typed proof never certifies a rounded, underflowed or lexically altered numeric receipt',()=>{
  for(const [token,normalized] of [
    ['9007199254740993','9007199254740992'], ['0.1234567890123456789','0.12345678901234568'],
    ['1e-400','0'], ['-0','0'], ['-0.0','0'], ['1e+21','1e+21'],
    ['9007199254740992','9007199254740992'], ['-9007199254740992','-9007199254740992'],
    ['1.00','1'], ['1E-7','1e-7'], ['1e-6','0.000001'], ['1e400','null'],
  ]) {
    const rows=row(`1|{"count":${token},"unit":"item"}`);
    assert.equal(typedReceiptReport(typed,base,rows),undefined,token);
    for(const rendered of [token,normalized])assert.equal(classify({rows,proposal:{...proposal,summary:`count: ${rendered}\nunit: "item"`}}).route,'strict',token);
  }
  for(const token of ['0','7','-7','9007199254740991','-9007199254740991','0.12345678901234568','1e-7','5e-324','0.000001']) {
    const rows=row(`1|{"count":${token},"unit":"item"}`);
    const expected=`count: ${token}\nunit: "item"`;
    assert.equal(typedReceiptReport(typed,base,rows)?.text,expected,token);
    assert.equal(classify({rows,proposal:{...proposal,summary:expected}}).status,'program_validated',token);
  }
});
test('fiction and private draft are distinct from factual claims or risky intent',()=>{
  const fiction='写一则虚构故事';const draft='撰写一份仅供我自己参考的草稿';
  assert.equal(classify({rows:[],userText:fiction,proposal:{...proposal,evidence:'虚构内容'}},{text:fiction}).status,'skipped_low_risk');
  assert.equal(classify({rows:[],userText:draft,proposal:{...proposal,evidence:'草稿'}},{text:draft}).route,'deferred');
  assert.equal(classify({rows:[],userText:draft+'：推荐买入什么'},{text:draft+'：推荐买入什么'}).route,'strict');
  assert.equal(classify({rows:[],userText:draft,canDefer:false},{text:draft}).route,'strict');
  assert.equal(classify({rows:[],userText:draft},{text:draft,scheduleTemplateId:'s'}).route,'strict');
  assert.equal(classify({rows:[],userText:'分析这个'},{text:'分析这个'}).route,'strict');
  // Privacy or a creative prefix cannot lower the risk of an arbitrary subject.
  for(const text of [
    draft+'：胸痛时的用药种类和用量',draft+'：税务申报和诉讼期限',draft+'：儿童用药指南',
    draft+'：随意未分类的主题',fiction+'，主题：儿童用药指南',fiction+'，主题：无害主题',
    '总结这份文档','撰写一份仅供参考的资料摘要','撰写一份仅供参考的分析草稿',
  ]) assert.equal(classify({rows:[],userText:text},{text}).route,'strict',text);
  assert.equal(classify({rows:[],userText:draft},{text:draft+'：未知扩展需求'}).route,'strict');
  assert.equal(classify({rows:data,userText:draft},{text:draft}).route,'strict','unclassified read material must not be deferred');
  assert.equal(classify({rows:[],userText:fiction},{text:fiction+'：扩展任务范围'}).route,'strict');
});

test('verification video anchors never enter adaptive plain-text paths, even without explicit files',()=>{
  const draft='撰写一份仅供我自己参考的草稿',fiction='写一则虚构故事';
  const marker='![视频：核验](/api/files/employees/e/t/media/verification-'+'a'.repeat(64)+'.mp4)';
  for(const text of [draft,fiction]){
    const plain={...proposal,body:'普通正文',summary:'摘要',evidence:'草稿',files:[]};
    const expected=text===draft?'deferred':'host';
    assert.equal(classify({rows:[],userText:text,proposal:plain},{text}).route,expected);
    for(const field of ['body','summary'] as const){
      const anchored={...plain,[field]:marker};
      assert.equal(classify({rows:[],userText:text,proposal:anchored},{text}).route,'strict');
      assert.equal(classify({mode:'off',rows:[],userText:text,proposal:anchored},{text}).status,'skipped_by_setting');
    }
    // A documentation example inside code is not a video publication.
    assert.equal(classify({rows:[],userText:text,proposal:{...plain,body:'`'+marker+'`'}},{text}).route,expected);
    assert.equal(classify({rows:[],userText:text,proposal:{...plain,files:[{name:'verification.mp4'}]}},{text}).route,'strict');
  }
});

async function fixture(text='撰写一份仅供我自己参考的草稿') {
  const dir=await mkdtemp(join(tmpdir(),'vega-adaptive-'));
  const store=await Store.open(join(dir,'fixture.sqlite'));
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,'')),new Chrome(store,new ChromeBridge(),''));
  engine.employee.closed=true;
  await store.run('INSERT INTO web_users VALUES(?,?,?,?,?,?,?)','owner','owner','unused','admin',0,Date.now(),0);
  await store.put('config',{model:'p/main',scenes:{lightweight:['p/main'],audit:['p/a']},provider:{p:{api:'openai-completions',baseURL:'https://unused.test',models:{main:{limit:{context:128000,output:8192}},a:{limit:{context:128000,output:8192}}}}}});
  const emp=await engine.employee.for((await engine.employee.create({name:'adaptive',cwd:dir},'owner')).id);
  const actor={source:'ui_control' as const,actorId:'owner'};
  await emp.control({action:'settings',deliveryReviewMode:'auto'},undefined,true,undefined,actor);
  const chat=await emp.chat('owner'); const user=await store.append(chat.id,{role:'user',actorId:'owner',text});
  const taskId=(await emp.execute('',{action:'add',kind:'todo',text})).value.id;
  await emp.updateTask(taskId,t=>{t.chatSource={session:chat.id,seq:user.seq!};t.creatorId='owner';t.status='running';});
  emp.busy.set(taskId,{session:'',computer:false});
  return {dir,store,engine,emp,actor,chat,taskId,task:async()=>(await emp.findTask(taskId))!,cleanup:async()=>{emp.busy.delete(taskId);await engine.close();await store.close();await rm(dir,{recursive:true,force:true});}};
}
test('progressive execution and adaptive review are independently authorized, persisted settings', {timeout:30000},async t=>{
  const f=await fixture();t.after(f.cleanup);const {emp,actor,store}=f;
  const save=(args:Record<string,unknown>,who=actor)=>emp.control({action:'settings',...args},undefined,true,undefined,who);
  const check=async(progressive:boolean,mode:string)=>{
    const saved=await emp.profile();
    assert.equal(saved.experimentalProgressiveQuery===true,progressive);
    assert.equal(saved.deliveryReviewMode,mode);
    assert.equal(saved.deliveryReviewEnabled,mode!=='off');
  };
  await check(false,'auto');
  await save({experimentalProgressiveQuery:true});await check(true,'auto');
  await save({deliveryReviewEnabled:true});await check(true,'auto'); // stale client cannot overwrite the selected mode
  await save({deliveryReviewMode:'off'});await check(true,'off');
  await save({deliveryReviewMode:'strict',experimentalProgressiveQuery:false});await check(false,'strict');
  await assert.rejects(save({deliveryReviewMode:'auto',experimentalProgressiveQuery:true},{...actor,actorId:'other'}),/管理权限/);
  await assert.rejects(save({deliveryReviewMode:'auto',experimentalProgressiveQuery:'true'}),/布尔值/);
  await check(false,'strict');
  await store.run("UPDATE web_users SET role='viewer' WHERE id='owner'");
  await assert.rejects(save({deliveryReviewMode:'auto',experimentalProgressiveQuery:true}),/管理权限/);
  await check(false,'strict');
});
for(const mode of ['pass','gaps','unavailable','accept','supplement','restart','share','lost_author'] as const) test('real Engine + SQLite deferred review / '+mode,{timeout:30000},async t=>{
  const f=await fixture();t.after(f.cleanup);
  const {emp,store,engine,taskId,actor,chat}=f;let worker=0,review=0;
  const summary=mode==='pass'?'Synthetic draft. '+ '柔和语气的练习段落；'.repeat(90):'Synthetic draft';
  const nextAction=mode==='pass'?'如果需要，'+'可以再调整文字语气，'.repeat(20)+'最后确认表述。':undefined;
  const expectedSummary=completionSummary({summary,nextAction});
  if(mode==='pass'){assert(summary.length>800);assert(nextAction!.length>120);assert(expectedSummary?.endsWith(nextAction!));}
  let started!:()=>void, unblock!:()=>void;
  const entered=new Promise<void>(resolve=>started=resolve), delay=new Promise<void>(resolve=>unblock=resolve);
  engine.providers.chat=async(_model,_system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    if(scene==='delivery-review'){
      review++; started(); await delay;
      if(mode==='unavailable')return {role:'assistant',text:'invalid verdict'};
      const packet=fixturePacket(rows.at(-1)!.text!);assert.equal(packet.proposal.summary,expectedSummary);
      return {role:'assistant',text:fixtureReview(rows.at(-1)!.text!,{passed:mode!=='gaps',basis:'answer',refs:[],missing:mode==='gaps'?['正文缺少约定内容']:[]})};
    }
    assert.equal(++worker,1,'main work must not replay');
    return {role:'assistant',calls:[{id:'submit',name:'task_complete',arguments:{summary,...(nextAction&&{nextAction}),evidence:'Draft text only, no outside claim.',deliverableRefs:[]}}]};
  };
  await emp.run(await f.task());
  const pending=await f.task();
  assert.equal(pending.status,'review_paused',JSON.stringify({result:pending.result,waiting:pending.waiting,error:pending.error}));
  assert.equal(pending.deliveryReviewStatus,'pending_review');assert.equal(review,0);assert.equal(worker,1);
  const pointer=pending.pendingDeliveryReview!; assert(pointer); const version=pending.deliveryVersions!.at(-1)!; assert.equal(version.status,'reviewing');assert(version.revisionFamily);
  assert.equal((await loadRevisionBase(store,emp.employeeId,pending))?.id,version.id);
  const chatBefore=(await store.messages(chat.id)).filter(m=>m.deliveryReviewStatus==='pending_review');assert.equal(chatBefore.length,1);assert(!chatBefore[0].conclusion);assert.match(chatBefore[0].text!,/Synthetic draft/);
  if(mode==='restart')await emp.updateTask(taskId,x=>{x.pendingDeliveryReview!.lease={token:'lost-process',until:Date.now()-10};});
  const running=(emp as any).runAdaptiveReview(taskId,pointer.id,new AbortController().signal);
  await entered;
  const liveReviewFlow=await readFlowCalls(store,pending.workSession!);
  const liveReviewCalls=liveReviewFlow.calls.filter(c=>c.role==='audit');
  assert.equal(liveReviewCalls.length,1);
  const reviewGroup=liveReviewCalls[0].reviewGroupId;assert(reviewGroup);
  assert.equal(liveReviewFlow.reviewGroups![reviewGroup].status,'running');
  const activeDetail=await readFlowCallDetail(store,await store.session(pending.workSession!),liveReviewCalls[0].id,{id:'owner',role:'admin'});
  assert(activeDetail&&activeDetail.mode!=='advisor');
  assert.notEqual(activeDetail.submission.finalOutcome?.verdict,'passed','pending receipt must never imply acceptance');
  if(mode==='pass')await (emp as any).runAdaptiveReview(taskId,pointer.id,new AbortController().signal); // a second live claim must be a no-op
  if(mode==='accept'){
    await assert.rejects(emp.control({action:'accept_unverified_draft',id:taskId,text:pending.unverifiedDraftVersion},undefined,true,undefined,{...actor,actorId:'other'}));
    await emp.control({action:'accept_unverified_draft',id:taskId,text:pending.unverifiedDraftVersion},undefined,true,undefined,actor);
  }
  if(mode==='share'){
    await store.run('INSERT INTO web_users VALUES(?,?,?,?,?,?,?)','reader','reader','unused','viewer',0,Date.now(),0);
    await changeShare(emp,{id:'owner',role:'admin'},{userId:'reader',access:'read'});
    assert.equal(await emp.deliveryVersion(taskId,version.id,undefined,'reader'),undefined);
    const visible=sharedTask((await emp.taskDetail(taskId))!,false);assert(!visible.deliveryVersions?.length);assert(!visible.partialReport);
    const member=sharedTask((await emp.taskDetail(taskId))!,true);assert.equal(member.canDecideFinalOffer,false);assert.equal(member.deliveryReviewStatus,undefined);assert.equal(member.deliveryReviewReason,undefined);
    assert.equal(await loadRevisionBase(store,emp.employeeId,(await f.task())),undefined,'a private draft must not become a shared revision base');
    await assert.rejects(emp.control({action:'accept_unverified_draft',id:taskId,text:pending.unverifiedDraftVersion},undefined,true,undefined,actor));
  }
  if(mode==='supplement')await emp.control({action:'answer',id:taskId,text:'新增要求，保留原稿但补充内容。'},undefined,true,undefined,actor);
  if(mode==='lost_author'){
    const job=await store.object<any>(ADAPTIVE_REVIEW_KIND,taskId);
    await store.run('DELETE FROM messages WHERE session=? AND seq=?',job.sessionId,job.authorCall.seq);
  }
  unblock(); await running;
  const result=await f.task();assert.equal(worker,1);assert.equal(review,1);
  const settledReviewFlow=await readFlowCalls(store,pending.workSession!);
  const settledReviewCalls=settledReviewFlow.calls.filter(c=>c.role==='audit');
  assert(settledReviewCalls.length>=1);
  assert(settledReviewCalls.every(c=>c.reviewGroupId===reviewGroup));
  const groupResult=settledReviewFlow.reviewGroups![reviewGroup];
  assert.notEqual(groupResult.status,'running');
  if(mode==='pass'||mode==='restart')assert.equal(groupResult.verdict,'passed');
  assert.equal(await store.object(ADAPTIVE_REVIEW_KIND,taskId),undefined);
  if(mode==='pass'||mode==='restart') {
    assert.equal(result.status,'done');assert.equal(result.deliveryVersions!.at(-1)!.status,'final');assert.equal(result.summary,expectedSummary);
    assert.equal(result.deliveryVersions!.at(-1)!.id,version.id);assert.equal(result.deliveryVersions!.at(-1)!.revisionFamily,version.revisionFamily);
    assert.equal((await loadRevisionBase(store,emp.employeeId,result))?.id,version.id);
    const cards=(await store.messages(chat.id)).filter(m=>m.taskNoticeId===chatBefore[0].taskNoticeId);assert.equal(cards.length,1);assert.equal(cards[0].seq,chatBefore[0].seq);assert.equal(cards[0].conclusion,'success');
    if(mode==='pass'){
      assert(cards[0].text?.includes(nextAction!),'final receipt retains the whole authored next action');
      const archived=await readDeliveryVersion(store,emp.employeeId,result,version.id);
      assert(archived&&'text'in archived&&archived.text.includes(expectedSummary!));
    }
  } else if(mode==='accept') {assert.equal(result.status,'done');assert.equal(result.deliveryQuality,'partial');assert.equal(result.deliveryVersions!.at(-1)!.status,'unverified');}
  else if(mode==='share') {assert.equal(result.status,'review_paused');assert.notEqual(result.deliveryVersions!.at(-1)!.status,'final');assert.equal((await botAlerts(store,emp.employeeId,'reader')).length,0);assert.equal(await emp.deliveryVersion(taskId,version.id,undefined,'reader'),undefined);assert.ok(await emp.deliveryVersion(taskId,version.id,undefined,'owner'));assert.equal(await readReviewRetryProposal(store,emp.employeeId,result,version.id),undefined);}
  else if(mode==='supplement') {assert.equal(result.status,'queued');assert.notEqual(result.deliveryVersions!.at(-1)!.status,'final');}
  else if(mode==='lost_author'){
    assert.equal(result.status,'review_paused');assert.equal(result.deliveryReviewStatus,'review_unavailable');
    assert.equal(result.deliveryVersions!.at(-1)!.status,'unavailable');assert.match(result.waiting,/宿主复核回执缺失/);
    assert.equal(result.unverifiedDraftVersion,undefined,'no unbound author may be confirmed as the original proposal');
    assert.ok((await store.messages(chat.id)).filter(m=>m.taskNoticeId===chatBefore[0].taskNoticeId).every(m=>m.conclusion!=='success'));
    const archive=await readDeliveryVersion(store,emp.employeeId,result,version.id);assert.ok(archive&&'text'in archive&&archive.text.includes('Synthetic draft'));
  }
  else {
    assert.equal(result.status,'review_paused');assert.equal(result.deliveryReviewStatus,mode==='gaps'?'review_gaps':'review_unavailable');const archive=await readDeliveryVersion(store,emp.employeeId,result,version.id);assert(archive&&'text'in archive&&archive.text.includes('Synthetic draft'));
    await emp.control({action:'accept_unverified_draft',id:taskId,text:result.unverifiedDraftVersion},undefined,true,undefined,actor);
    const accepted=await f.task();assert.equal(accepted.status,'done');assert.equal(accepted.deliveryQuality,'partial');assert.equal(accepted.deliveryReviewStatus,undefined);
    assert.equal(accepted.deliveryVersions!.at(-1)!.id,version.id);assert.equal(accepted.deliveryVersions!.at(-1)!.status,'unverified');
    assert.equal(review,1,'human acceptance after failure must not invoke review again');
    assert.equal((await store.messages(chat.id)).filter(m=>m.taskNoticeId===chatBefore[0].taskNoticeId).length,1);
  }
});

test('actual owner shared Bot task stays strict, no private pending card', {timeout:30000},async t=>{
 const f=await fixture();t.after(f.cleanup);const {store,emp,engine,chat}=f;
 await store.run('INSERT INTO web_users VALUES(?,?,?,?,?,?,?)','reader','reader','unused','viewer',0,Date.now(),0);
 await changeShare(emp,{id:'owner',role:'admin'},{userId:'reader',access:'read'});let reviews=0;
 engine.providers.chat=async(_m,_s,rows,_d,_sig,_emit,_k,_cache,_defer,_scope,scene)=>{if(scene==='delivery-review'){reviews++;return {role:'assistant',text:fixtureReview(rows.at(-1)!.text!,{passed:true,basis:'answer',refs:[],missing:[]})};}return {role:'assistant',calls:[{id:'close',name:'task_complete',arguments:{summary:'Synthetic result',evidence:'Only draft prose.',deliverableRefs:[]}}]};};
 await emp.run(await f.task());assert.equal((await f.task()).status,'done');assert.equal(reviews,1);assert.equal((await store.messages(chat.id)).filter(m=>m.deliveryReviewStatus==='pending_review').length,0);
});

for(const mode of ['typed','fiction','bad_ref','bad_alias'] as const)test('real host fast path / '+mode,{timeout:30000},async t=>{
 const f=await fixture(mode==='typed'?typed:'写一则虚构故事');t.after(f.cleanup);
 const path=join(f.dir,'sample.json'); await writeFile(path,'{"count":7,"unit":"item"}');
 if(mode==='typed'){const contract='VEGA_REPORT_V1 '+JSON.stringify({path,fields:['count','unit']});const u=await f.store.append(f.chat.id,{role:'user',actorId:'owner',text:contract});await f.emp.updateTask(f.taskId,t=>{t.text=contract;t.chatSource={session:f.chat.id,seq:u.seq!};});}
 let turns=0,review=0;
 f.engine.providers.chat=async(_m,_s,rows,_defs,_sig,_emit,_k,_cache,_defer,_scope,scene)=>{
   if(scene==='delivery-review'){review++; const packet=fixturePacket(rows.at(-1)!.text!);return {role:'assistant',text:fixtureReview(rows.at(-1)!.text!,{passed:true,basis:packet.receipts.length?'receipts':'answer',refs:packet.receipts.map((r:any)=>r.ref),missing:[]})};}
   turns++;
   if(mode==='typed'&&turns===1)return {role:'assistant',calls:[{id:'read',name:'read',arguments:{path}}]};
   if(mode==='typed'){const proof=rows.find(r=>r.role==='tool'&&r.name==='read')!;return {role:'assistant',calls:[{id:'end',name:'task_complete',arguments:{summary:'count: 7\nunit: "item"',evidence:'main#'+proof.seq,deliverableRefs:[]}}]};}
   if((mode==='bad_ref'||mode==='bad_alias')&&turns===1)return {role:'assistant',calls:[{id:'bad',name:'task_complete',arguments:{summary:'虚构的小狐狸故事。',evidence:mode==='bad_alias'?'main m00999':'main#999',deliverableRefs:[]}}]};
   return {role:'assistant',calls:[{id:'end',name:'task_complete',arguments:{summary:'虚构的小狐狸故事。',evidence:'虚构创作',deliverableRefs:[]}}]};
 };
 await f.emp.run(await f.task());const done=await f.task();
 assert.equal(done.status,'done',JSON.stringify({waiting:done.waiting,result:done.result,error:done.error,notes:(await f.store.messages(done.workSession!)).slice(-2).map(r=>r.text)}));
 if(mode!=='bad_ref'&&mode!=='bad_alias'){assert.equal(review,0,'fast path must not invoke a reviewer');assert.equal(done.deliveryReviewStatus,mode==='typed'?'program_validated':'skipped_low_risk');assert(!(await readFlowCalls(f.store,done.workSession!)).calls.some(c=>c.role==='audit'),'program/skip creates no fictitious audit stage');}
 else {assert.equal(review,1,'host rejection invokes no model; corrected proposal after a known objection goes strict');assert.equal(done.deliveryReviewStatus,undefined);}
 if(mode==='bad_ref'||mode==='bad_alias'){const rows=await f.store.messages(done.workSession!);assert.ok(rows.some(r=>r.callId==='bad'&&r.error&&r.text?.includes('delivery_evidence_missing')),'mandatory preflight rejects invalid citation');}
});

for(const mode of ['ordinary','during_call','missing_receipt','missing_author','wrong_receipt'] as const)
test('durable task_complete receipt and SQLite/Engine restart / '+mode, {timeout:30000},async t=>{
 const f=await fixture();const {chat,emp,taskId,dir}=f;let worker=0;
 f.engine.providers.chat=async()=>{assert.equal(++worker,1);return {role:'assistant',calls:[{id:'submit',name:'task_complete',arguments:{summary:'Saved before restart',evidence:'Draft only.',deliverableRefs:[]}}]};};
 await emp.run(await f.task());const pending=await f.task();assert.equal(pending.deliveryReviewStatus,'pending_review');
 const job=await f.store.object<any>(ADAPTIVE_REVIEW_KIND,taskId);assert(job?.authorCall);
 assert.equal(job.authorCall.callId,'submit');
 const original=(await f.store.messages(job.sessionId)).filter(r=>r.role==='tool'&&r.callId==='submit');assert.equal(original.length,1);
 assert.equal(JSON.parse(original[0].text!).jobId,job.id);
 let interruptedGroup:string|undefined;
 if(mode==='during_call'){
   let entered!:()=>void;const started=new Promise<void>(resolve=>entered=resolve);
   f.engine.providers.chat=async(_m,_s,_rows,_d,signal,_emit,_k,_cache,_defer,_scope,scene)=>{
     assert.equal(scene,'delivery-review');entered();
     await new Promise<void>((_,reject)=>{
       if(signal.aborted)reject(signal.reason);
       else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
     });
     throw Error('unreachable');
   };
   const abort=new AbortController(),running=(emp as any).runAdaptiveReview(taskId,job.id,abort.signal);
   await started;
   const stage=await readFlowCalls(f.store,job.sessionId);
   interruptedGroup=stage.calls.find(c=>c.role==='audit')?.reviewGroupId;assert(interruptedGroup);
   assert.equal(stage.reviewGroups![interruptedGroup].status,'running');
   abort.abort();await running;
   assert.equal((await f.task()).pendingDeliveryReview?.id,job.id);
   await emp.updateTask(taskId,x=>{x.pendingDeliveryReview!.lease={token:'lost-process',until:Date.now()-10};});
 }
 // Reproduce the durable crash window in actual SQLite before a real Engine
 // restart. Missing author or mismatched receipt must fail closed.
 if(mode==='missing_receipt')await f.store.run('DELETE FROM messages WHERE session=? AND seq=?',job.sessionId,original[0].seq);
 if(mode==='missing_author')await f.store.run('DELETE FROM messages WHERE session=? AND seq=?',job.sessionId,job.authorCall.seq);
 if(mode==='wrong_receipt')await f.store.run('UPDATE messages SET data=? WHERE session=? AND seq=?',JSON.stringify({...original[0],text:JSON.stringify({ok:true,code:'delivery_review_pending',jobId:'wrong-job'})}),job.sessionId,original[0].seq);
 const employeeId=emp.employeeId; await f.engine.close();await f.store.close();
 const store=await Store.open(join(dir,'fixture.sqlite'));const reopened=await Engine.create(store,new Catalog(store,new Subscriptions(store,'')),new Chrome(store,new ChromeBridge(),''));
 t.after(async()=>{await reopened.close();await store.close();await rm(dir,{recursive:true,force:true});});
 const worker2=await reopened.employee.for(employeeId);let reviews=0;
 assert.equal((await worker2.profile()).deliveryReviewMode,'auto');
 assert.equal(await store.get('migration:delivery-review-default-off-v1',false),true,'no new migration erases post-migration auto');
 reopened.providers.chat=async(_m,_s,rows,_d,_sig,_emit,_k,_cache,_defer,_scope,scene)=>{assert.equal(scene,'delivery-review','main work must never replay on restart');reviews++;return {role:'assistant',text:fixtureReview(rows.at(-1)!.text!,{passed:true,basis:'answer',refs:[],missing:[]})};};
 await reopened.employee.start();
 for(let i=0;i<200&&(await worker2.findTask(taskId))?.pendingDeliveryReview;i++)await new Promise(r=>setTimeout(r,25));
 const settled=(await worker2.findTask(taskId))!;assert(!settled.pendingDeliveryReview);assert.equal(worker,1);
 const cards=(await store.messages(chat.id)).filter(r=>r.tasks?.some(x=>x.id===taskId)&&r.deliveryVersion);assert.equal(cards.length,1);
 const receipts=(await store.messages(job.sessionId)).filter(r=>r.role==='tool'&&r.callId==='submit');
 if(mode==='ordinary'||mode==='during_call'||mode==='missing_receipt'){
   assert.equal(settled.status,'done');assert.equal(reviews,1);assert.equal(cards[0].conclusion,'success');
   assert.equal(settled.deliveryVersions!.at(-1)!.id,pending.deliveryVersions!.at(-1)!.id);
   assert.equal(receipts.length,1);const outcome=JSON.parse(receipts[0].text!);
   assert.equal(outcome.ok,true);assert.equal(outcome.initialStatus,'pending_review');assert.equal(outcome.jobId,job.id);
   assert.equal(outcome.recoveredPending,mode==='missing_receipt'?true:undefined);
   const index=await readFlowCalls(store,job.sessionId),flow=index.calls.filter(c=>c.role==='audit');assert(flow.length);
   const group=flow[0].reviewGroupId;assert(group);
   assert(flow.every(c=>c.reviewGroupId===group));
   if(mode==='during_call'){
     assert.equal(group,interruptedGroup,'persisted job and author resume the existing stage');
     assert.equal(flow.length,2,'both interrupted and resumed transport retained');
     assert.equal(flow[0].status,'stopped');
   }
   assert.equal(index.reviewGroups![group].verdict,'passed');
   assert.equal(index.reviewGroups![group].status,'returned');
   const last=await readFlowCallDetail(store,await store.session(job.sessionId),flow.at(-1)!.id,{id:'owner',role:'admin'});
   assert.equal((last as any)?.verdict,'passed');assert.equal((last as any)?.submission?.callSeq,job.authorCall.seq);assert.equal((last as any)?.submission?.resultSeq,receipts[0].seq);
 }else{
   assert.equal(reviews,0);assert.equal(settled.status,'review_paused');assert.equal(settled.deliveryReviewStatus,'review_unavailable');assert.match(settled.waiting,/宿主复核回执缺失/);
   assert.equal(settled.deliveryVersions!.at(-1)!.status,'unavailable');assert.notEqual(cards[0].conclusion,'success');assert.equal(receipts.length,1);
   assert.equal(JSON.parse(receipts[0].text!).code,'delivery_review_pending','never overwrite an unrelated receipt');
   const originalDraft=await readDeliveryVersion(store,employeeId,settled,pending.deliveryVersions!.at(-1)!.id);assert(originalDraft&&'text'in originalDraft&&originalDraft.text.includes('Saved before restart'));
 }
});
