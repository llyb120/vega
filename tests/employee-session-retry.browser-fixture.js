import {createVaporApp,nextTick} from "vue";
import App from "/web/src/App.vue";
import "/web/src/style.css";

const fixture=window.__recordFixture,result=document.getElementById("result");
const scenario=new URL(location.href).searchParams.get("scenario"),nativeFetch=window.fetch.bind(window);
const requests=[],errors=[];
const flowCase=scenario==="flow-parent"?fixture.flowParent:scenario==="flow-call"?fixture.flowOnly:scenario==="flow-switch"?fixture.flowSwitch:null;
let failNextFlow=false,holdFlow=false,heldFlow=null,releaseFlow,holdParent=false,heldParent=null,releaseParent;
const detailView=()=>document.querySelector("[data-testid='flow-call-detail-view']");
const flowReads=()=>matching(flowCase.id).filter(r=>new URLSearchParams(r.query).get("flowCall")===flowCase.call);
const mainReads=()=>matching(flowCase.id).filter(r=>!new URLSearchParams(r.query).has("flowCall"));
let holdA=scenario==="race",heldA=null,releaseA,holdOlder=scenario==="race",olderPending=null,releaseOlder,restoreOnNextRead=false;
const path=(bot,session)=>"/employees/"+encodeURIComponent(bot)+"/sessions/"+encodeURIComponent(session);
const requestPath=id=>"/api/sessions/"+encodeURIComponent(id);
const record=()=>document.querySelector(".employee-session"),banner=()=>record()?.querySelector(".banner.error");
const text=()=>document.body.innerText||"";
const marker=(s)=>record()?.innerText.includes(s);
const fail=(s)=>{throw Error(s+"; "+text().slice(0,600)+"; requests="+JSON.stringify(requests.slice(-8))+"; errors="+errors.join(";"));};
function check(value,why){if(!value)fail(why);}
async function wait(fn,label,ms=12000){const end=Date.now()+ms;
 do{await nextTick();const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,30));}while(Date.now()<end);fail(label);
}
function navigate(bot,session){history.pushState(null,"",path(bot,session));window.dispatchEvent(new PopStateEvent("popstate"));}
const matching=id=>requests.filter(r=>r.path===requestPath(id));
const action=async name=>check((await nativeFetch("/__record_transition/"+name,{method:"POST"})).ok,"actual fixture transition failed");

(async()=>{try{
 const login=await nativeFetch("/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username:"record-owner",password:fixture.password})});
 check(login.ok,"actual login failed");
 const initial=flowCase?path(flowCase.bot,flowCase.id):scenario==="retry"?path(fixture.aBot,fixture.delayed):scenario==="shared"?path(fixture.foreignBot,fixture.foreignSession):scenario==="unknown"?path("missing-record-bot",fixture.aSession):path(fixture.aBot,fixture.aSession);
 history.replaceState(null,"",initial);
 window.fetch=async(url,init={})=>{
  const u=new URL(url,location.href),receipt={path:u.pathname,query:u.search,status:"pending"};
  if(u.pathname.startsWith("/api/"))requests.push(receipt);
  if(flowCase&&u.pathname===requestPath(flowCase.id)&&u.searchParams.get("flowCall")===flowCase.call){
   // Inject one transient transport failure only to expose the actual
   // detail-only Retry control. The subsequent 404s come from actual
   // SQLite/H3 after deleting the exact parent or call, without SSE.
   if(failNextFlow){failNextFlow=false;receipt.status=500;return new Response(JSON.stringify({statusMessage:"Synthetic transient detail transport fault"}),{status:500,headers:{"Content-Type":"application/json"}});}
   if(holdFlow){
    holdFlow=false;const r=await nativeFetch(url,{...init,signal:undefined}),bytes=await r.arrayBuffer();heldFlow=receipt;
    await new Promise(ok=>releaseFlow=ok);receipt.status=r.status;return new Response(bytes,{status:r.status,headers:r.headers});
   }
  }
  if(holdParent&&flowCase&&u.pathname===requestPath(flowCase.id)&&!u.searchParams.has("flowCall")){
   holdParent=false;const r=await nativeFetch(url,{...init,signal:undefined}),bytes=await r.arrayBuffer();heldParent=receipt;
   await new Promise(ok=>releaseParent=ok);receipt.status=r.status;return new Response(bytes,{status:r.status,headers:r.headers});
  }
  if(holdA&&u.pathname===requestPath(fixture.aSession)){
   holdA=false;const r=await nativeFetch(url,{...init,signal:undefined}),bytes=await r.arrayBuffer();heldA=receipt;
   await new Promise(ok=>releaseA=ok);receipt.status=r.status;
   return new Response(bytes,{status:r.status,headers:r.headers});
  }
  if(holdOlder&&u.pathname===requestPath(fixture.bSession)&&u.searchParams.has("before")){
   holdOlder=false;olderPending=receipt;await new Promise(ok=>releaseOlder=ok);
  }
  if(restoreOnNextRead&&u.pathname===requestPath(fixture.delayed)){
   restoreOnNextRead=false;await action("restore");
  }
  const r=await nativeFetch(url,init);receipt.status=r.status;return r;
 };
 const app=createVaporApp(App);app.config.errorHandler=e=>errors.push(String(e));app.mount("#app");
 if(scenario==="retry"){
  await wait(()=>banner()&&matching(fixture.delayed).some(r=>r.status===404),"actual missing-record 404");
  // No network await between arming restoration and clicking the actual
  // button: a legitimate background read must not consume the 404 first.
  const retry=await wait(()=>banner()?.querySelector("button:not(:disabled)"),"available retry control");
  const n=matching(fixture.delayed).length;
  restoreOnNextRead=true;retry.click();
  await wait(()=>matching(fixture.delayed).slice(n).some(r=>r.status===200),"retry must send an authentic same-ID GET after restoration",6000);
  await wait(()=>marker("EXACT_RESTORED_SAME_ID")&&!banner(),"restored same record displayed");
  check(matching(fixture.delayed).slice(n).filter(r=>r.query.includes("limit=")).length===1,"one click must not duplicate or retarget initial record read");
  check(!matching(fixture.aSession).length&&!matching(fixture.bSession).length,"retry retargeted another record");
 }else if(scenario==="scope"){
  await wait(()=>marker("EXACT_OWNER_A"),"valid A record");
  navigate(fixture.aBot,fixture.legacy);await wait(()=>marker("EXACT_LEGACY_ORIGINAL")&&!marker("EXACT_OWNER_A"),"same task original historical record");
  navigate(fixture.aBot,fixture.oldWithoutBot);await wait(()=>marker("EXACT_LEGACY_WITHOUT_BOT"),"old owner record without Bot field is proved by its exact task link");
  check(requests.some(r=>r.path==="/api/employees/"+fixture.aBot+"/tasks/"+fixture.aTask&&r.status===200),"actual authoritative legacy link read");
  navigate(fixture.aBot,fixture.unrelated);await wait(()=>banner(),"unlinked scope-less session refused");
  check(!marker("EXACT_UNLINKED_WITHOUT_BOT")&&!marker("EXACT_LEGACY_WITHOUT_BOT"),"raw task id alone was treated as a proved record link");
  navigate(fixture.aBot,fixture.bSession);await wait(()=>banner(),"mismatched actual Bot record refused");
  check(!marker("EXACT_OWNER_B")&&!marker("EXACT_LEGACY_ORIGINAL"),"wrong Bot record shown");
  const n=matching(fixture.aSession).length;
  navigate("missing-record-bot",fixture.aSession);
  await wait(()=>!record(),"unknown Bot must not open session under default Bot");
  await new Promise(r=>setTimeout(r,150));check(matching(fixture.aSession).length===n,"unknown Bot caused raw session read");
 }else if(scenario==="shared"){
  await wait(()=>banner()&&matching(fixture.foreignSession).some(r=>r.status===404),"real foreign session denied even for admin on shared Bot");
  check(!text().includes("EXACT_FOREIGN_PRIVATE_RECORD"),"foreign raw content exposed");
  check(banner().innerText.includes("这条执行记录暂时无法查看")&&!banner().innerText.includes("Session not found"),"opaque raw English error should be explained neutrally");
  check(banner().querySelector("button"),"explicit retry should remain available");
 }else if(scenario==="unknown"){
  await wait(()=>document.querySelector(".employee-header"),"ordinary Bot workspace after missing route");
  await new Promise(r=>setTimeout(r,200));check(!record()&&!matching(fixture.aSession).length,"cold unknown Bot caused raw session read");
 }else if(scenario==="race"){
  await wait(()=>heldA,"actual held authorized A response");
  navigate(fixture.bBot,fixture.bSession);await wait(()=>marker("EXACT_OWNER_B"),"B record loads before delayed A");
  releaseA();await wait(()=>heldA.status===200,"physically returned old A response");
  await new Promise(r=>setTimeout(r,100));check(marker("EXACT_OWNER_B")&&!marker("EXACT_OWNER_A"),"late A overwrote B");
  // Real deletion in local SQLite, deliberately without SSE: pagination
  // itself must honor the latest denial rather than wait for a broadcast.
  const older=await wait(()=>olderPending||record()?.querySelector(".load-older button"),"actual automatic or user-triggered older page");
  if(!olderPending)older.click();
  await wait(()=>olderPending,"native older request queued");
  await action("remove-b");releaseOlder();
  await wait(()=>matching(fixture.bSession).some(r=>r.query.includes("before=")&&r.status===404),"real older page denial");
  await wait(()=>banner()&&!marker("EXACT_OWNER_B")&&!text().includes("EXACT_OWNER_B TITLE"),"denied older read clears cached record, title and messages");
 }else if(flowCase){
  await wait(()=>text().includes(flowCase.title),"actual authorized flow parent");
  const list=await wait(()=>[...document.querySelectorAll(".stage-flow-aside [role='tab']")].find(b=>b.textContent.trim()==="列表"),"actual flow list");
  list.click();
  const audit=await wait(()=>document.querySelector(".stage-flow-aside .list-stage-btn.audit"),"actual saved audit call");
  if(scenario==="flow-switch")holdFlow=true;
  audit.click();
  if(scenario==="flow-switch"){
   await wait(()=>heldFlow,"actual held authorized detail bytes");
   navigate(fixture.aBot,fixture.aSession);await wait(()=>marker("EXACT_OWNER_A"),"other exact parent loads before old detail");
   releaseFlow();await wait(()=>heldFlow.status===200,"physically returned old detail response");
   await new Promise(r=>setTimeout(r,100));
   check(marker("EXACT_OWNER_A")&&!detailView()&&!text().includes(flowCase.marker),"late flow detail overwrote current record");
   check(!matching(fixture.aSession).some(r=>new URLSearchParams(r.query).has("flowCall")),"stale selection dispatched a call against a different record");
  }else{
   await wait(()=>detailView()?.innerText.includes(flowCase.marker)&&flowReads().some(r=>r.status===200),"actual persisted audit detail");
   const refresh=await wait(()=>document.querySelector(".record-header [aria-label='刷新记录']:not(:disabled)"),"actual header refresh");
   const old=mainReads().length;
   failNextFlow=true;refresh.click();
   const retry=await wait(()=>detailView()?.querySelector(".banner.error button:not(:disabled)"),"detail-only Retry after synthetic transient transport fault");
   await wait(()=>mainReads().slice(old).some(r=>r.status===200),"concurrent normal parent refresh completed");
   await wait(()=>!refresh.disabled,"parent refresh settled");
   check(detailView()?.innerText.includes(flowCase.marker),"transient transport failure must not be confused with definitive denial");
   await action(scenario==="flow-parent"?"remove-flow-parent":"remove-flow-call");
   const n=mainReads().length,f=flowReads().length;
   holdParent=true;retry.click();
   await wait(()=>flowReads().slice(f).some(r=>r.status===404),"actual detail-only retry denial");
   await wait(()=>heldParent,"actual same-ID parent authorization recheck issued",5000);
   await wait(()=>!text().includes(flowCase.marker)&&!text().includes(flowCase.title),"cached detail, title and graph hidden before actual parent response");
   releaseParent();
   if(scenario==="flow-parent"){
    await wait(()=>!detailView()&&banner()&&!text().includes(flowCase.marker)&&!text().includes(flowCase.title),"parent denial clears entire record and title after exact recheck",5000);
    check(mainReads().slice(n).some(r=>r.status===404),"same-ID parent recheck must honor actual H3 denial");
   }else{
    await wait(()=>detailView()?.querySelector(".banner.error")?.innerText.includes("你仍可返回执行记录或重试")&&!detailView()?.innerText.includes(flowCase.marker),"call-only missing clears prior detail and fallback",5000);
    check(mainReads().slice(n).some(r=>r.status===200),"same-ID parent recheck proved still accessible");
    check(text().includes(flowCase.title),"authorized parent title was lost");
    const back=await wait(()=>detailView()?.querySelector(".audit-hero-actions button"),"return to authorized main record");
    back.click();await wait(()=>!detailView()&&marker("EXACT_AUTHORIZED_PARENT_MESSAGE"),"authorized main record remains viewable");
   }
   check(!matching(fixture.aSession).length&&!matching(fixture.bSession).length,"denied call retargeted unrelated record");
  }
 }else fail("unknown scenario");
 check(!errors.length,"unhandled App errors");result.textContent="PASS";
}catch(e){result.textContent=String(e?.stack||e);}})();
