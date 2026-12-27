import assert from "node:assert/strict";
import { test } from "node:test";
import { Auth } from "../server/core/auth";
import { Store } from "../server/core/store";
import { newOnboarding, normalizeOnboarding, transitionOnboarding, LESSON_IDS, ONBOARDING_STEPS, ONBOARDING_OFFER_MS } from "../shared/onboarding";
import { LABS, demoOutcome } from "../web/src/tutorial-demo";
import { DEMO_MATTERS, DEMO_RULES, initialDemoPicks, publishDemoRules, importDemoRules } from "../web/src/tutorial-scenarios";
import { shownLocally, rememberShownLocally } from "../web/src/tutorial-presentation";

test("every stable lesson is an isolated interactive exercise; learning/replaying is bounded", () => {
  assert.deepEqual(Object.keys(LABS).sort(),[...LESSON_IDS].sort());
  assert.equal(new Set(LESSON_IDS).size, ONBOARDING_STEPS);
  let s = newOnboarding();
  assert.equal(transitionOnboarding(s,"back",1),s);
  assert.equal(transitionOnboarding(s,"claim",0),s);
  s = transitionOnboarding(s,"claim",1)!;
  assert.equal(transitionOnboarding(s,"claim",2),s);
  assert.equal(s.autoPresented,false);
  s=transitionOnboarding(s,"present",2)!;
  assert.equal(s.autoPresented,true);
  assert.equal(s.presentedOfferRevision,2);
  assert.equal(normalizeOnboarding(s).presentedOfferRevision,2);
  const restarted=transitionOnboarding(transitionOnboarding(newOnboarding(),"claim",1),"restart",2)!;
  assert.equal(restarted.revision,s.revision);
  assert.equal(restarted.presentedOfferRevision,undefined);
  assert.equal(transitionOnboarding(s,"restart",3)!.presentedOfferRevision,undefined);
  assert.equal(transitionOnboarding(s,"finish-intro",3)!.presentedOfferRevision,undefined);
  assert.equal(normalizeOnboarding({...s,presentedOfferRevision:1}).presentedOfferRevision,undefined);
  for (const id of LESSON_IDS) {
    assert.equal(s.lessonId,id);
    assert.equal(typeof demoOutcome(id,0),"string");
    assert.equal(demoOutcome(id,-1),null);
    assert.equal(demoOutcome(id,100),null);
    s=transitionOnboarding(s,"next",s.revision)!;
  }
  assert.equal(s.status,"completed");
  assert.equal(transitionOnboarding(s,"resume",s.revision),s);
  s=transitionOnboarding(s,"restart",s.revision)!;
  assert.equal(s.status,"active");assert.equal(s.autoPresented,true);
  s=transitionOnboarding(s,"go",s.revision,"vault")!;
  assert.equal(s.lessonId,"vault");
  s=transitionOnboarding(s,"pause",s.revision)!;
  assert.equal(transitionOnboarding(s,"next",s.revision),s);
  s=transitionOnboarding(s,"resume",s.revision)!;
  assert.equal(s.lessonId,"vault");
  assert.equal(demoOutcome("__proto__",0),null);
});

test("real SQLite one-time per-person enrollment and competing device claims; skip and replay never reset other users", async () => {
  const store=await Store.open(":memory:");
  const token="synthetic-test-setup-token",password="synthetic-test-only-pass";
  try {
    const auth=new Auth(store,token);
    const {principal:a}=await auth.setup({setupToken:token,username:"operator",password});
    const b=await auth.add({username:"viewer",role:"viewer",password});
    await store.run("UPDATE web_users SET lastLogin=? WHERE id=?",Date.now()-5000,b.id);
    await auth.login({username:"viewer",password});
    assert.deepEqual(await auth.ensureOnboarding(b.id),newOnboarding());
    assert.deepEqual(await Promise.all([auth.ensureOnboarding(a.user.id),auth.ensureOnboarding(a.user.id)]),[newOnboarding(),newOnboarding()]);
    const devices=await Promise.all(Array.from({length:8},()=>auth.applyOnboarding(a.user.id,"claim",1)));
    assert.equal(devices.filter(r=>r.applied).length,1);
    assert(devices.every(r=>!r.onboarding?.autoPresented && r.onboarding?.offerUntil));
    assert.equal((await auth.applyOnboarding(a.user.id,"release",1)).applied,false);
    // Simulate owner tab disappearing with its reservation unacknowledged.
    const expired={...(await auth.onboarding(a.user.id))!,offerUntil:Date.now()-1};
    await store.save("user-onboarding",a.user.id,expired);
    assert.equal((await auth.applyOnboarding(a.user.id,"present",2)).applied,false);
    const reclaimed=await auth.applyOnboarding(a.user.id,"claim",2);
    assert.equal(reclaimed.applied,true);assert.equal(reclaimed.onboarding?.autoPresented,false);
    assert.equal((await auth.applyOnboarding(a.user.id,"release",2)).applied,false);
    assert.equal((await auth.applyOnboarding(a.user.id,"present",2)).applied,false);
    const acknowledged=await auth.applyOnboarding(a.user.id,"present",3);
    assert.equal(acknowledged.applied,true);assert.equal(acknowledged.onboarding?.offerUntil,undefined);
    assert.equal(acknowledged.onboarding?.presentedOfferRevision,3);
    assert.equal((await auth.applyOnboarding(a.user.id,"present",3)).onboarding?.presentedOfferRevision,3);
    const paused=await auth.applyOnboarding(a.user.id,"pause",4);
    assert.equal(paused.onboarding?.status,"paused");assert.equal(paused.onboarding?.presentedOfferRevision,undefined);
    assert.equal((await auth.applyOnboarding(a.user.id,"next",4)).applied,false);
    await auth.applyOnboarding(a.user.id,"resume",5);
    await auth.applyOnboarding(a.user.id,"skip",6);
    assert.equal((await auth.ensureOnboarding(a.user.id))?.status,"skipped");
    assert.equal((await auth.applyOnboarding(a.user.id,"claim",7)).applied,false);
    assert.equal((await auth.applyOnboarding(a.user.id,"restart",7)).onboarding?.autoPresented,true);
    assert.deepEqual(await auth.onboarding(b.id),newOnboarding());
    await assert.rejects(auth.applyOnboarding(b.id,"go",1,"javascript:fake"),{statusCode:400});
    await assert.rejects(auth.applyOnboarding(b.id,"claim",1,"vault"),{statusCode:400});
    await assert.rejects(auth.applyOnboarding(b.id,"next",-1),{statusCode:400});
    // Only our teaching state changed. No fake credential, action details, or example text is stored.
    const records=await store.objects("user-onboarding");
    assert(records.every(r=>Object.keys(r).sort().join()===Object.keys(newOnboarding()).sort().join()));
    for(const [status,step,revision,offer] of [["completed",4,6,false],["skipped",1,2,false],["active",2,2,false],["paused",3,4,false],["active",1,1,true]] as const) {
      const legacy={status,step,revision};
      await store.save("user-onboarding",b.id,legacy);
      assert.equal((await auth.ensureOnboarding(b.id))?.autoPresented,!offer);
      assert.deepEqual(await store.object("user-onboarding",b.id),legacy); // no eager rewrite
      assert.equal((await auth.applyOnboarding(b.id,"claim",revision)).applied,offer);
    }
    const upgraded=normalizeOnboarding({...newOnboarding(),autoPresented:true,curriculumVersion:1});
    assert.equal(upgraded.autoPresented,true);
    // Expiration is not a hard dependency on the process that reserved it.
    const initial=newOnboarding(), lease=transitionOnboarding(initial,"claim",1,undefined,100)!;
    assert.equal(lease.offerUntil,100+ONBOARDING_OFFER_MS);
    assert.equal(transitionOnboarding(lease,"present",2,undefined,lease.offerUntil),lease);
    const recovered=transitionOnboarding(lease,"next",2,undefined,16000)!;
    assert.equal(recovered.autoPresented,true);assert.equal(recovered.lessonId,"delegate");assert.equal(recovered.offerUntil,undefined);
    const dismissed=transitionOnboarding(lease,"skip",2,undefined,16000)!;
    assert.equal(dismissed.status,"skipped");assert.equal(dismissed.autoPresented,true);
    const released=transitionOnboarding(lease,"release",2,undefined,150)!;
    assert.equal(released.autoPresented,false);assert.equal(released.offerUntil,undefined);
    assert.equal(transitionOnboarding(released,"present",2,undefined,200),released);
  } finally {await store.close();}
});

// In an unavailable/private storage environment the document receipt still
// prevents repeat offers. Browser storage persistence is covered by the app fixture.
test("local presentation receipts are account and curriculum scoped",()=>{
  assert.equal(shownLocally("fixture-account-a",2),false);
  rememberShownLocally("fixture-account-a",2);
  assert.equal(shownLocally("fixture-account-a",2),true);
  assert.equal(shownLocally("fixture-account-a",3),false);
  assert.equal(shownLocally("fixture-account-b",2),false);
  assert.equal(shownLocally(undefined,2),false);
  rememberShownLocally("fixture-account-b",undefined);
  assert.equal(shownLocally("fixture-account-b",2),false);
});

test("matter timeline and published work principles are scoped, local fixtures on the unchanged route",()=>{
  assert.equal(ONBOARDING_STEPS,26);
  assert.equal(DEMO_MATTERS.club.tasks.length,2);
  assert.equal(DEMO_MATTERS.archive.tasks.length,1);
  assert(!DEMO_MATTERS.archive.intent.includes("预算"));
  const picks=initialDemoPicks();
  const original=publishDemoRules(picks);
  assert.deepEqual(original,[
    {title:"汇报顺序",text:"先列比较过程，再给结论。"},
    {title:"报价口径",text:"报价注明是否含税。"},
  ]);
  const firstImport=importDemoRules([],original);
  assert.deepEqual(firstImport,[
    {title:"汇报顺序",text:"先列比较过程，再给结论。",localId:1,localVersion:"V1"},
    {title:"报价口径",text:"报价注明是否含税。",localId:2,localVersion:"V1"},
  ]);
  picks.report="V1"; // user rolled one rule back; the other is unchanged
  const publication=publishDemoRules(picks);
  assert.deepEqual(publication,[
    {title:"汇报顺序",text:"先给结论，再列依据。"},
    {title:"报价口径",text:"报价注明是否含税。"},
  ]);
  picks.report="V2";picks.price="V2";
  assert(!JSON.stringify(publication).includes("V2"));
  assert(!JSON.stringify(publication).includes(DEMO_RULES.report.versions.V2));
  assert.equal(publishDemoRules(picks)[1].text,DEMO_RULES.price.versions.V2);
  assert.equal(firstImport[0].text,DEMO_RULES.report.versions.V2);
  assert.deepEqual(importDemoRules(firstImport,original),firstImport);
  const secondImport=importDemoRules(firstImport,publication);
  assert.equal(firstImport.length,2);
  assert.deepEqual(secondImport,[...firstImport,{title:"汇报顺序",text:"先给结论，再列依据。",localId:3,localVersion:"V1"}]);
  assert.deepEqual(importDemoRules(secondImport,publication),secondImport);
  assert.deepEqual(importDemoRules([],publication).map(({text,localVersion})=>({text,localVersion})),
    [{text:DEMO_RULES.report.versions.V1,localVersion:"V1"},{text:DEMO_RULES.price.versions.V1,localVersion:"V1"}]);
  assert.deepEqual(initialDemoPicks(),{report:"V2",price:"V1"});
});

test("short introduction may finish at the first lesson without claiming all exercises; old accounts remain seen",()=>{
  const s=newOnboarding();
  const finished=transitionOnboarding(s,"finish-intro",s.revision)!;
  assert.equal(finished.status,"completed");assert.equal(finished.introCompleted,true);
  assert.equal(finished.step,1);assert.equal(finished.lessonId,"hello");
  assert.equal(normalizeOnboarding(finished).introCompleted,true);
  assert.equal(transitionOnboarding(finished,"claim",finished.revision),finished);
  assert.equal(transitionOnboarding(finished,"finish-intro",s.revision),finished);
  const old=normalizeOnboarding({...s,autoPresented:true,status:"completed",step:26,lessonId:"stop"});
  assert.equal(old.autoPresented,true);assert.equal(old.introCompleted,undefined);assert.equal(old.step,26);
  const replay=transitionOnboarding(finished,"restart",finished.revision)!;
  assert.equal(replay.autoPresented,true);assert.equal(replay.introCompleted,undefined);
});
