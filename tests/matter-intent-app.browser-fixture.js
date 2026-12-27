import {createVaporApp,nextTick} from "vue";
import App from "/web/src/App.vue";
import "/web/src/style.css";

const fixture=window.__matterFixture,result=document.getElementById("result"),params=new URL(location.href).searchParams;
const scenario=params.get("scenario")||"owner",nativeFetch=window.fetch.bind(window);
const requests=[],errors=[];
let app;
function check(ok,label){if(!ok)throw Error(label+"; "+(document.body.innerText||"").slice(0,900)+"; "+errors.join(";"))}
async function wait(fn,label,ms=12000){
 const end=Date.now()+ms;
 do{await nextTick();const value=fn();if(value)return value;await new Promise(r=>setTimeout(r,30))}while(Date.now()<end);
 throw Error(label+"; "+(document.body.innerText||"").slice(0,1000)+"; requests="+JSON.stringify(requests.slice(-8)));
}
const panel=()=>document.querySelector(".matter-intent-panel");
const contents=()=>panel()?.innerText||"";
const nav=()=>document.querySelector(".employee-tabs");
const navTab=(text)=>[...(nav()?.querySelectorAll("button")||[])].find(el=>el.querySelector(".tab-name")?.textContent.trim()===text&&el.getClientRects().length);
const selector=()=>panel()?.querySelector('select[aria-label="切换事项"]');
const matterCalls=()=>requests.filter(r=>r.path.endsWith("/matter"));
const rootKey="matter:"+fixture.matterId,oldKey="task:"+fixture.legacyId,otherKey="matter:"+fixture.otherMatter;
function geometry(){
 const node=panel();check(node,"missing panel");
 const b=node.getBoundingClientRect();
 check(document.documentElement.scrollWidth<=innerWidth+1&&node.scrollWidth<=node.clientWidth+1&&b.left>=-1&&b.right<=innerWidth+1,"matter view overflows");
 for(const row of node.querySelectorAll(".intent-card,.matter-event,.matter-pending-row,.matter-selector")){
  const r=row.getBoundingClientRect();
  check(r.width>0&&r.left>=b.left-1&&r.right<=b.right+1&&row.scrollWidth<=row.clientWidth+1,"clipped matter row");
 }
 const top=navTab("意图")?.getBoundingClientRect();
 check(top&&top.width>=30&&top.left>=-1&&top.right<=innerWidth+1,"Intent tab inaccessible");
}
async function choose(key,expect){
 const before=matterCalls().length;
 const select=await wait(selector,"missing selector");
 check([...select.options].some(o=>o.value===key),"missing authorized matter choice "+key);
 select.value=key;select.dispatchEvent(new Event("change",{bubbles:true}));await nextTick();
 await wait(()=>contents().includes(expect),"missing selected matter "+expect);
 await new Promise(r=>setTimeout(r,150));
 check(matterCalls().length===before+1,"selection must send one GET only");
 geometry();
}
(async()=>{
 try{
  const username=scenario==="readonly"?"matter-viewer":scenario==="revoke"?"matter-member":"matter-owner";
  // Real local synthetic account: native browser cookie/CSRF login,
  // no mocked application API, no paid provider or actual user data.
  const login=await nativeFetch("/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username,password:fixture.password})});
  check(login.ok,"synthetic login failed");
  history.replaceState(null,"","/employees/"+encodeURIComponent(fixture.botId)+"/intent");
  window.fetch=async(url,init={})=>{
   const u=new URL(url,location.href), method=String(init.method||"GET").toUpperCase();
   if(u.pathname.startsWith("/api/"))requests.push({path:u.pathname,query:u.search,method});
   return nativeFetch(url,init);
  };
  app=createVaporApp(App);app.config.errorHandler=e=>errors.push(String(e));app.mount("#app");
  await wait(()=>contents().includes(fixture.currentGoal)&&selector(),"true App did not open current authorized matter",25000);
  check(navTab("意图")?.getAttribute("aria-current")==="page","intent route/tab not selected");
  check(navTab("任务"),"tasks shortcut missing");
  check(scenario==="readonly"?!navTab("对话"):!!navTab("对话"),"readonly/chat rule changed");
  geometry();
  check(selector().value===rootKey,"current actionable matter not selected");
  check(matterCalls().length===1&&matterCalls()[0].method==="GET","initial view must use exactly one matter GET");
  check(![...panel().querySelectorAll(".intent-card")].some(x=>x.textContent.includes(fixture.oldGoal)),"obsolete understanding appeared as current");
  check(!panel().querySelector(".matter-pending").textContent.includes("早期执行"),"historical unknown was marked actionable");
  check(panel().querySelector(".matter-neutral-records")?.textContent.includes("其他未展示意图"),"honest historical gaps not retained");
  check(panel().querySelector("ol.matter-events")?.textContent.includes("最新进展"),"actual current observation should be in chronology");
  check([...selector().options].length===3,"same-title matter and legacy should not merge");
  const checkOther=async()=>{
   await choose(otherKey,fixture.otherGoal);
   check(!panel().querySelector(".intent-card")&&contents().includes("目前尚无可确认的当前理解"),"invalid newest intent revived an older current card");
   check(!contents().includes("SYNTHETIC_MALFORMED_LATEST"),"incomplete intent body was disclosed");
   check([...panel().querySelectorAll(".matter-event")].some(e=>e.textContent.includes("历史意图")&&e.textContent.includes(fixture.otherGoal)),"valid earlier history was discarded");
   check(panel().querySelector(".matter-event strong.warn")?.textContent==="部分交付"&&!panel().querySelector(".matter-event strong.ok"),"partial delivery presented as complete");
  };
  if(scenario==="owner"){
   check(contents().includes(fixture.pendingQuestion),"actual current pending question not visible");
   const more=[...panel().querySelectorAll("button")].find(b=>b.textContent.includes("加载事项更早执行"));
   check(more,"server paging unavailable");
   more.click();
   await wait(()=>contents().includes(fixture.rootGoal),"older real execution not paged");
   check(matterCalls().length===2&&new URLSearchParams(matterCalls()[1].query).has("before"),"paging didn't use actual opaque cursor");
   check(panel().querySelector("ol.matter-events"),"one chronology absent");
   check(document.querySelectorAll("ol.matter-events").length===1,"multiple visual histories");
   await choose(oldKey,"历史独立记录");
   check(!contents().includes(fixture.currentGoal),"old singleton leaked current matter");
   check(contents().includes("未登记事项"),"legacy boundary not visible");
   await checkOther();
   check(!contents().includes(fixture.currentGoal),"similar title merged unrelated matters");
   await choose(rootKey,fixture.currentGoal);
   const source=[...panel().querySelectorAll(".intent-sources button")].find(b=>b.dataset.taskId===fixture.currentTask);
   check(source,"current intent exact task link absent");source.click();await nextTick();
   await wait(()=>location.pathname.endsWith("/tasks/"+fixture.currentTask)&&!panel(),"opening task from real intent did not use existing navigation");
   check(navTab("意图"),"mobile intent shortcut lost after opening tasks");
   navTab("意图").click();await wait(()=>contents().includes(fixture.currentGoal),"intent not restored from exact task context");
   check(selector().value===rootKey,"returning from task lost the selected matter");
  }else{
   check(!contents().includes(fixture.privateMarker),"shared page leaked owner-only intent draft");
   check(!panel().querySelector("textarea"),"shared intent has an edit control");
   if(scenario==="readonly")await checkOther();
   if(scenario==="revoke"){
    // Test-only external change, performed by the fixture owner through the real
    // sharing route, not an action available to the subject's Intent tab.
    const changed=await nativeFetch("/__matter_fixture_revoke",{method:"POST"});
    check(changed.ok,"fixture could not revoke the grant");
    const refresh=panel()?.querySelector('[aria-label="刷新当前事项"]');if(refresh&&refresh.getClientRects().length)refresh.click();
    const denied=await nativeFetch("/api/employees/"+fixture.botId+"/tasks/"+fixture.currentTask+"/matter");
    check(denied.status===404||denied.status===403,"revoked grant still reads matter API");
    await wait(()=>!document.body.innerText.includes(fixture.currentGoal),"revoked UI retained private stale matter");
   }
  }
  check(requests.every(r=>!r.path.endsWith("/matter")||r.method==="GET"),"intent mutated matter");
  check(!requests.some(r=>r.method!=="GET"&&(/\/tasks(?:\/|$)/.test(r.path)||r.path.endsWith("/control"))),"intent created/changed tasks");
  check(!errors.length,"uncaught application errors");
  result.textContent="PASS";
 }catch(e){result.textContent=e.stack||String(e);}
 finally{
  // Retain rendered state for screenshot, except after error. Browser teardown
  // closes all local realtime connections and leaves no background work.
  if(result.textContent!=="PASS")app?.unmount();
 }
})();
