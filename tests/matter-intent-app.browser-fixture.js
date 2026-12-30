import {createVaporApp,nextTick} from "vue";
import App from "/web/src/App.vue";
import "/web/src/style.css";
import {setTheme} from "/web/src/theme.js";

const fixture=window.__matterFixture,result=document.getElementById("result"),params=new URL(location.href).searchParams;
const scenario=params.get("scenario")||"owner",nativeFetch=window.fetch.bind(window);
const requests=[],errors=[];
const fixtureStart=performance.now();let stageStart=fixtureStart,previewReturns=0,recordClick;
function receiptKind(r){
 if(r.path.endsWith("/sessions/"+fixture.revisionSession))return "exact-session";
 if(r.path.includes("/sessions/"))return "session";
 if(r.path.endsWith("/matters"))return r.query.includes("lane=executions")?"execution-lane":r.query.includes("lane=activity")?"activity-lane":"directory";
 if(r.path.endsWith("/matter-feed"))return "matter-feed";
 if(r.path.includes("/events"))return "events";
 return "other";
}
// Private synthetic fixture counters, without request bodies, URLs or user identifiers.
window.__matterFixtureDiagnostic=()=>{
 const now=performance.now(),pane=recordClick&&document.querySelector(".matter-execution-pane"),text=pane?.innerText||"";
 return {elapsedMs:Math.round(now-fixtureStart),stageMs:Math.round(now-stageStart),previewReturns,
  pending:requests.filter(r=>r.status==="pending").length,
  recent:requests.slice(-6).map(r=>[receiptKind(r),r.method,r.status]),appErrors:errors.length,
  ...(recordClick&&{recordClick:{fired:recordClick.fired,connected:recordClick.connected,disabled:recordClick.disabled,visible:recordClick.visible,
   elapsedMs:Math.round(now-recordClick.at),pane:!!pane,header:!!pane?.querySelector(".record-header"),options:pane?.querySelectorAll(".record-option").length||0,
   exactText:text.includes(fixture.revisionLiveLog),readOnly:text.includes("只读执行记录"),error:!!pane?.querySelector('[role="alert"]'),
   after:requests.slice(recordClick.index).slice(-8).map(r=>[receiptKind(r),r.method,r.status])}})};
};
window.__matterFixtureStage="module initialized";
let holdUnreadState=false, unreadStateReleases=[];
let holdAttentionPath="",attentionHeld=null,attentionRelease,attentionArrived=false;
let app, holdNext=false, holdRefreshHead=false, held=false, release,heldRefreshReceipt,heldExactReceipt,holdRecheckQuery=null,heldRecheckReceipt,recheckRelease,failRemovedExact=false,failedRemovedReceipt, holdChatSource=false, chatSourceHeld=false, chatSourceRelease, chatSourceArrived=false;
function check(ok,label){if(!ok)throw Error(label+"; "+(document.body.innerText||"").slice(0,900)+"; "+errors.join(";"))}
async function wait(fn,label,ms=12000){
 window.__matterFixtureStage="wait: "+label;stageStart=performance.now();
 const end=Date.now()+ms;
 do{await nextTick();const value=fn();if(value){window.__matterFixtureStage="after: "+label;return value;}await new Promise(r=>setTimeout(r,30))}while(Date.now()<end);
 throw Error(label+"; "+(document.body.innerText||"").slice(0,1000)+"; errors="+errors.join(";")+"; requests="+JSON.stringify(requests.slice(-8)));
}
const panel=()=>document.querySelector(".matter-workspace"),contents=()=>panel()?.innerText||"";
const artifactWorkspace=()=>document.querySelector(".bot-artifacts:not(.bot-intentions)");
const artifactOpenedFor=row=>{const box=artifactWorkspace()?.querySelector(".artifact-detail-panel");return box?.dataset.selectedArtifactKey===row?.dataset.artifactKey?box.querySelector(".artifact-opened"):null;};
async function artifactDirectoryVisible(){
 const work=artifactWorkspace(),column=work?.querySelector(".artifact-column");
 if(!column?.getClientRects().length){work?.querySelector('[aria-label="返回产物列表"]')?.click();await wait(()=>artifactWorkspace()?.querySelector(".artifact-column")?.getClientRects().length,"return to actual artifact directory");}
}
async function openArtifactRow(row){
 check(row,"actual artifact row exists");
 if(artifactOpenedFor(row))return;
 await artifactDirectoryVisible();
 const current=[...(artifactWorkspace()?.querySelectorAll("li[data-artifact-key]")||[])].find(r=>r.dataset.artifactKey===row.dataset.artifactKey);
 check(current?.getClientRects().length,"artifact row remains visible in authorized directory");
 current.querySelector(".artifact-opening").click();
}

const navTab=text=>[...document.querySelectorAll(".employee-tabs button")].find(e=>e.querySelector(".tab-name")?.textContent.trim()===text&&e.getClientRects().length);
const entries=()=>[...(panel()?.querySelectorAll(".matter-directory-item")||[])],entry=id=>entries().find(e=>e.dataset.matterId===id),selectedEntry=()=>entries().find(e=>e.getAttribute("aria-current")==="true");
const button=(where,title)=>[...(where?.querySelectorAll("button")||[])].find(b=>b.textContent.trim()===title&&b.getClientRects().length);
const directoryVisible=()=>!!panel()?.querySelector(".matter-directory")?.getClientRects().length;
const detailVisible=()=>!!panel()?.querySelector(".matter-detail")?.getClientRects().length;
function geometry(){const p=panel(),b=p.getBoundingClientRect();check(p.scrollWidth<=p.clientWidth+1&&b.left>=-1&&b.right<=innerWidth+1,"workspace overflows");
 for(const item of p.querySelectorAll("li,article,.matter-directory-item,.matter-detail"))if(item.getClientRects().length)check(item.scrollWidth<=item.clientWidth+1,"clipped content");}
const notesModal=()=>document.querySelector('dialog[aria-label="产物批注"][open]');
const closeNotes=async()=>{notesModal().querySelector('[aria-label="关闭批注"]').click();await wait(()=>!notesModal(),"annotation dialog closed")};
async function saveSelectedNote(container,comment,asset){
 button(container,"批注").click();const modal=await wait(notesModal,"actual original annotation opened");
 if(asset){
  const row=[...modal.querySelectorAll(".asset")].find(el=>el.innerText.includes(asset));
  check(row&&button(row,"批注此项"),"exact attachment not annotatable");button(row,"批注此项").click();
 }else{
  const body=modal.querySelector(".review-body"),text=document.createTreeWalker(body,NodeFilter.SHOW_TEXT).nextNode();
  check(text,"real text for annotation");const range=document.createRange();range.selectNodeContents(text);
  const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
 }
 const input=await wait(()=>modal.querySelector('textarea[aria-label="批注内容"]'),"actual annotation draft");
 input.value=comment;input.dispatchEvent(new Event("input",{bubbles:true}));
 await wait(()=>!button(modal,"添加批注")?.disabled,"annotation can add");button(modal,"添加批注").click();
 await wait(()=>!button(modal,"仅保存批注")?.disabled,"annotation can save");button(modal,"仅保存批注").click();
 await wait(()=>!notesModal(),"actual annotation saved");
}
async function verifyNotes(container,comment,readonly=false,forbidden=""){
 button(container,readonly?"查看批注":"批注").click();const modal=await wait(notesModal,"actual saved-note dialog");
 const values=[...modal.querySelectorAll(".note-list textarea,.note-list .note p")].map(el=>el.value||el.innerText);
 if(comment)check(values.includes(comment),"expected exact-version annotation absent");
 if(!comment)check(!values.some(x=>x.startsWith("原版批注")),"another original version borrowed annotations");
 if(forbidden)check(!values.some(x=>x.includes(forbidden)),"annotation borrowed from another frozen version");
 if(readonly)check(!button(modal,"仅保存批注")&&!modal.querySelector("textarea"),"readonly annotation editor writable");
 await closeNotes();
}
async function verifyPreviewExport(container,expected,excluded,keyboard=false){
      const previewCount=(await (await nativeFetch("/__matter_preview_receipt")).json()).length;
      const originalOpen=window.open;let tab;window.open=(...args)=>{tab=originalOpen.apply(window,args);return tab;};
      try{
       const preview=button(container,"HTML 预览");
       if(keyboard){preview.focus({preventScroll:true});result.textContent="press-key:Enter:header-preview";await wait(()=>tab,"Enter opens the real preview window");}
       else preview.click();
       let previewURL="";
       const deadline=Date.now()+12000;
       while(Date.now()<deadline){const urls=await (await nativeFetch("/__matter_preview_receipt")).json();if(urls.length>previewCount){previewURL=urls.at(-1);break;}await new Promise(r=>setTimeout(r,60));}
       check(tab&&previewURL.startsWith("/preview/html/"),"actual browser form did not materialize selected version");
       const html=await nativeFetch(previewURL);const text=await html.text();
       check(html.ok&&text.includes(expected)&&excluded.every(x=>!text.includes(x)),"native HTML preview mixed frozen versions");
      }finally{window.open=originalOpen;tab?.close();}
      // Explicitly return to the main tab, as a person would after viewing
      // a popup. Full Chrome may keep the opener hidden after closing it;
      // Headless Shell does not model that focus change. Never waive the
      // original real-time budget or the subsequent publication assertions.
      result.textContent="foreground-after-preview:"+(previewReturns+1);
      await wait(()=>result.textContent==="pending"&&document.visibilityState==="visible","return to foreground after actual HTML preview");
      previewReturns++;
      let downloaded,downloadName;const createBlob=URL.createObjectURL,clickLink=HTMLAnchorElement.prototype.click;
      URL.createObjectURL=function(blob){if(blob.type.includes("text/html"))downloaded=blob;return createBlob.call(this,blob);};
      HTMLAnchorElement.prototype.click=function(){if(this.download)downloadName=this.download;return clickLink.call(this);};
      try{button(container,"导出").click();(await wait(()=>button(container,"HTML"),"export format menu")).click();
       await wait(()=>downloadName&&downloaded,"actual HTML export and native download link");
       const text=await downloaded.text();check(downloadName.endsWith(".html")&&text.includes(expected)&&excluded.every(x=>!text.includes(x)),"selected old-version exported bytes changed");
      }finally{URL.createObjectURL=createBlob;HTMLAnchorElement.prototype.click=clickLink;}
}
async function choose(id){
 if(selectedEntry()?.dataset.matterId===id&&detailVisible())return;
 if(!directoryVisible()){panel().querySelector('[aria-label="返回事项列表"]').click();await wait(directoryVisible,"return to actual directory");}
 const target=entry(id);check(target&&target.getClientRects().length,"selected matter is not reachable");
 target.click();await wait(detailVisible,"selected matter detail");
 await wait(()=>panel()?.querySelector(".unified-timeline"),"one immediately visible unified chronology");
}

(async()=>{
 try{
  const username=["matter-overview-readonly","compact-progress-shared","record-shared","readonly","rsi-readonly","rsi-native-regrant-readonly","rsi-cadence-active-readonly","nav-cold-readonly", "artifact-readonly","artifact-header-readonly","intention-readonly","matter-revisions-readonly","unified-shell-readonly","active-order-readonly","desktop-side-panel-readonly","workspace-unread-readonly","matter-attention-readonly"].includes(scenario)?"matter-viewer":["compact-progress-revoke","revoke","artifact-revoke","intention-revoke","refresh-matter-revoke","refresh-artifact-revoke","matter-attention-member"].includes(scenario)?"matter-member":"matter-owner";
  // Real local synthetic account: native browser cookie/CSRF login,
  // no mocked application API, no paid provider or actual user data.
  window.__matterFixtureStage="synthetic login";
  const login=await nativeFetch("/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username,password:fixture.password})});
  check(login.ok,"synthetic login failed");
  window.__matterFixtureStage="login complete";
  const isIntent=scenario==="intentions"||scenario.startsWith("intention-");
  const removed=scenario==="refresh-remove-matter-slot"?fixture.removedMatter:scenario==="refresh-remove-artifact-slot"?fixture.removedArtifact:scenario==="refresh-remove-opened-slot"?fixture.removedOpened:scenario==="refresh-remove-recheck-slot"?fixture.removedRecheck:null;
  const unreadSample=scenario==="workspace-unread-readonly"?"readonly":scenario==="workspace-unread-matter"?"matter"+innerWidth:String(innerWidth);
  const attentionSample=scenario==="matter-attention-session-race"?"session":scenario==="matter-attention-member"?"member":scenario==="matter-attention-readonly"?"readonly":String(innerWidth);
  const selectedBot=scenario.startsWith("matter-overview")?fixture.overview.bot:scenario==="rsi-natural-control"?fixture.naturalControlBots[innerWidth===1280?1280:390].id:(scenario==="matter-note-apply"||scenario==="intention-correction"||scenario.startsWith("intention-annot"))?fixture.correctionBot:scenario==="compact-progress-rsi"?fixture.rsiBot:(scenario.startsWith("compact-progress")||scenario==="record-multiple")?fixture.compactBot:scenario.startsWith("matter-attention")?fixture.attentionBots[attentionSample].bot:scenario.startsWith("workspace-unread")?fixture.unreadBots[unreadSample]:scenario.startsWith("desktop-side-panel")?fixture.sideBot:scenario.startsWith("active-order")?fixture.activeOrderBot:removed?removed.bot:scenario==="refresh-ended-intent"?fixture.intentBot:scenario.startsWith("refresh-paged")?fixture.responsiveBot:(scenario.startsWith("matter-revisions")||scenario==="revision-reference"||scenario==="unified-shell-readonly"||scenario.startsWith("refresh-"))?fixture.revisionBot:isIntent?fixture.intentBot:(scenario.startsWith("responsive")||["navigation","nav-cold","unified-shell"].includes(scenario))?fixture.responsiveBot:scenario.startsWith("rsi-cadence-active")?fixture.nativeCadenceBots[innerWidth===1280?1280:390].id:scenario.startsWith("rsi-native-regrant")?fixture.nativeRenewBot:scenario.startsWith("rsi")?fixture.rsiBot:scenario==="first"?fixture.emptyBot:scenario==="pages"||scenario==="directory"?fixture.pagedBot:fixture.botId;
  const coldAnchor=scenario==="nav-cold"?fixture.responsiveB:scenario==="nav-cold-readonly"?fixture.dotRoot:"";
  const directoryURL="/employees/"+encodeURIComponent(selectedBot)+"/intent";
  history.replaceState(null,"",(isIntent?"/employees/"+encodeURIComponent(selectedBot)+"/intentions":scenario==="artifacts"||scenario.startsWith("artifact-")||scenario.includes("refresh-artifact")||scenario==="refresh-paged-artifact"||scenario==="refresh-remove-artifact-slot"?"/employees/"+encodeURIComponent(selectedBot)+"/artifacts":directoryURL)+(coldAnchor?"/"+encodeURIComponent(coldAnchor):""));
  if(scenario==="matter-note-apply"||scenario.startsWith("matter-overview")&&!scenario.endsWith("readonly")||scenario==="workspace-unread"||scenario==="workspace-unread-matter"||scenario.startsWith("desktop-side-panel")&&!scenario.endsWith("readonly")||scenario==="unified-shell"||scenario==="revision-reference"||scenario==="chat-matter-link"||scenario==="chat-side-matter-link"||scenario==="desktop-side-badge-switch"||scenario==="rsi-record-fallback")history.replaceState(null,"","/employees/"+encodeURIComponent(selectedBot)+"/chat");
  window.fetch=async(url,init={})=>{
   const u=new URL(url,location.href), method=String(init.method||"GET").toUpperCase();
   const receipt={path:u.pathname,query:u.search,method,status:"pending"};if(u.pathname.startsWith("/api/"))requests.push(receipt);
   if(scenario.startsWith("matter-attention")&&method==="POST"&&u.pathname.endsWith("/control"))receipt.body=JSON.parse(init.body);
   if(holdChatSource&&u.pathname.endsWith("/matters")&&u.searchParams.get("from")===fixture.dotChild){
     holdChatSource=false;const res=await nativeFetch(url,{...init,signal:undefined}),bytes=await res.arrayBuffer();
     chatSourceHeld=true;await new Promise(r=>chatSourceRelease=r);chatSourceArrived=true;
     return new Response(bytes,{status:res.status,headers:res.headers});
   }
   if(holdAttentionPath&&u.pathname===holdAttentionPath&&method==="GET"){
    holdAttentionPath="";const res=await nativeFetch(url,{...init,signal:undefined}),bytes=await res.arrayBuffer();
    attentionHeld={status:res.status,body:JSON.parse(new TextDecoder().decode(bytes))};
    await new Promise(r=>attentionRelease=r);attentionArrived=true;receipt.status=res.status;
    return new Response(bytes,{status:res.status,headers:res.headers});
   }
   if(holdRecheckQuery&&u.pathname===holdRecheckQuery.path&&u.search===holdRecheckQuery.query){
    holdRecheckQuery=null;const res=await nativeFetch(url,{...init,signal:undefined}),bytes=await res.arrayBuffer();
    heldRecheckReceipt=receipt;await new Promise(r=>recheckRelease=r);receipt.status=res.status;
    return new Response(bytes,{status:res.status,headers:res.headers});
   }
   if(failRemovedExact&&u.pathname.endsWith("/matter-feed")&&u.searchParams.has("exact")){
    const res=await nativeFetch(url,init);receipt.status=res.status;
    if(res.status===404){failRemovedExact=false;failedRemovedReceipt=receipt;throw TypeError("synthetic transport loss after real removed-source denial");}
    return res;
   }
   if(holdRefreshHead&&(u.pathname.endsWith("/matter-feed")||u.pathname.endsWith("/artifact-feed"))&&!u.searchParams.has("exact")){
    holdRefreshHead=false;heldRefreshReceipt=receipt;const res=await nativeFetch(url,{...init,signal:undefined});const bytes=await res.arrayBuffer();
    held=true;await new Promise(r=>release=r);receipt.status=res.status;return new Response(bytes,{status:res.status,headers:res.headers});
   }
   if(holdNext&&(u.pathname.endsWith("/matter-feed")||(u.pathname.endsWith("/artifact-feed")||u.pathname.endsWith("/active-intents"))&&u.searchParams.has("exact"))){
    holdNext=false;heldExactReceipt=receipt;
    // Capture an authentic earlier response. Ignore client cancellation in this
    // one transport operation to test the component generation guard as well.
    const res=await nativeFetch(url,{...init,signal:undefined});const bytes=await res.arrayBuffer();
    held=true;await new Promise(r=>release=r);receipt.status=res.status;
    return new Response(bytes,{status:res.status,headers:res.headers});
   }
   let response;
   try{response=await nativeFetch(url,init);receipt.status=response.status;}
   catch(e){receipt.status=e?.name==="AbortError"?"aborted":"failed";throw e;}
   if(scenario.startsWith("workspace-unread")){
    if(method==="GET"&&u.pathname.endsWith("/artifact-feed")&&!u.searchParams.has("exact")&&response.ok){const page=await response.clone().json();receipt.updateReceipt=page.updateReceipt;receipt.third=page.cards?.some(c=>c.title==="第三份真实资料");}
    if(method==="GET"&&u.pathname.endsWith("/matters")&&u.searchParams.get("view")==="directory"&&response.ok){const page=await response.clone().json();receipt.matterReceipt=page.updateReceipt;receipt.newMatter=page.items?.some(x=>x.title==="真实新增结果");}
    if(method==="POST"&&u.pathname.endsWith("/workspace-updates"))receipt.body=JSON.parse(init.body);
    if(method==="GET"&&u.pathname.endsWith("/workspace-updates")&&holdUnreadState){
     // Preserve real H3 response; only control when the browser sees it.
     await new Promise(resolve=>unreadStateReleases.push(resolve));
    }
   }
   if(["dot-reply","responsive-reply","rsi-cadence-active","rsi-natural-control"].includes(scenario)&&method==="POST"&&u.pathname.endsWith("/messages")){receipt.body=JSON.parse(init.body);if(scenario==="dot-reply"&&requests.filter(r=>r.body?.matterReply).length===1)throw Error("synthetic lost acknowledgement");}
   return response;
  };
  window.__matterFixtureStage="mount App";
  app=createVaporApp(App);app.config.errorHandler=e=>errors.push(String(e));app.mount("#app");
  window.__matterFixtureStage="App mounted";
  if(scenario==="matter-note-apply"){
   const base=innerWidth+2000,id=fixture.noteMatters[base],taskId=fixture.noteTasks[base];
   (await wait(()=>navTab("事项"),"conversation to actual matters")).click();
   await wait(()=>entry(id),"exact matter directory row");await choose(id);
   (await wait(()=>panel()?.querySelector('[data-current-intent="true"] .intent-link'),"visible current goal in matter")).click();
   const toolbar=await wait(()=>panel()?.querySelector(".opened .intent-note-tools .note-entry"),"current exact authorized card, same annotation UI");
   check(requests.some(r=>r.path.endsWith("/active-intents")&&r.query.includes("exact=")),"missing authenticated source lookup");toolbar.click();
   (await wait(()=>panel()?.querySelector('[aria-label="批注目标"]'),"target goal block")).click();
   const input=await wait(()=>panel().querySelector(".intent-note-input"),"write correction in matter");input.value="原事项内的意图更正：报价只看本周";input.dispatchEvent(new Event("input",{bubbles:true}));
   (await wait(()=>panel()?.querySelector('.note-compose button[type="submit"]:not(:disabled)'),"local note text bound")).click();
   const submit=await wait(()=>panel().querySelector(".note-submit:not(:disabled)"),"draft stays local");
   check(!requests.some(r=>r.path.endsWith("/active-intents/correct")),"editing must not resume work");submit.click();
   await wait(()=>panel().innerText.includes("批注已发送，原事项正在更新理解。"),"same matter confirms accepted batch");
   check(requests.filter(r=>r.path.endsWith("/active-intents/correct")&&r.method==="POST").length===1&&location.pathname.includes("/employees/"+selectedBot),"one submission; no new task or bot navigation");result.textContent="PASS";return;
  }
  if(scenario.startsWith("matter-overview")){
   const f=fixture.overview,readonly=scenario.endsWith("readonly"),isFailed=scenario.endsWith("failed"),draft=scenario.endsWith("draft"),waiting=scenario.endsWith("waiting");
   const rail=()=>panel()?.querySelector(".unified-timeline"),outputs=rail,intents=rail;
   if(scenario.endsWith("banner")){
    await wait(()=>document.querySelector(".chat-main .employee-chat")||document.querySelector(".chat-composer"),"ordinary chat surface loaded");
    check(!document.querySelector(".attention-strip,.attention-notice,.attention-choices"),"no persistent top banner or spacer");
    const badge=await wait(()=>document.querySelector('.sidebar [data-sidebar-id="'+selectedBot+'"] .count-action'),"unchanged attention sidebar badge");
    check(Number(badge.textContent.trim())===2,"real owner count");badge.click();
    await wait(()=>entry(f.waitingMatter),"canonical original matter via sidebar");await choose(f.waitingMatter);
    await wait(()=>panel()?.querySelector(".personal-requests .matter-decision-actions"),"authorized source directly actionable");
    (await wait(()=>navTab("对话"),"original conversation")).click();
    check(!document.querySelector(".attention-strip,.attention-notice"),"return to conversation must not restore the banner");
    result.textContent="PASS";return;
   }
   if(!readonly)(await wait(()=>navTab("事项"),"matters tab in real chat")).click();
   const id=draft?f.waitingTwoMatter:isFailed?f.failedMatter:waiting?f.waitingMatter:f.worksMatter;
   await wait(()=>entry(id),"authorized destination in directory");await choose(id);await wait(()=>rail()?.querySelector("li"),"actual single progress / content timeline");
   check(panel().querySelectorAll('ol[aria-label="事项时间线"]').length===1&&!panel().querySelector(".matter-history,.matter-products,.matter-intents,.headline-summary"),"one rail, no duplicate sections or header");
   geometry();if(innerWidth===1440&&!readonly)check(document.querySelector(".desktop-workspace-split")&&document.querySelector(".chat-composer textarea")?.getClientRects().length,"desktop preserves original chat");
   if(isFailed){
    check(rail().querySelector('[data-status="failed"] .milestone-dot.failed')&&rail().innerText.includes("失败"),"real failed execution not inferred from quiet status");
    check(!outputs().querySelector(".content-link")&&!intents().querySelector('[data-current-intent="true"]'),"no fake results or revived current intent");
    const past=await wait(()=>intents().querySelector('[data-record-only="true"] .intent-link'),"genuinely indexed terminal intent on the same rail");
    check(past.innerText.includes("在本地用真实退出码判定测试结果"),"past intent never becomes active");
    past.click();await wait(()=>panel().querySelector("article.opened")&&contents().includes("逐项核对当前数据"),"exact read-only terminal intent");
    check(!panel().querySelector(".intent-note-tools,.note-submit"),"historical intent cannot correct or wake work");
    panel().querySelector(".return-record").click();
   }else if(draft){
    const action=await wait(()=>panel().querySelector(".personal-requests .matter-decision-actions"),"registered original host closeout decision");
    await wait(()=>button(action,"继续完成剩余工作"),"genuine verified same-session continuation (not partial acceptance)");
    const note=action.querySelector(".decision-question");check(note?.tagName==="DETAILS"&&!note.open&&!action.innerText.includes("已保存报告草稿"),"full host boilerplate is not the leading action");
    note.open=true;await nextTick();check(note.innerText.includes("本地实现与测试"),"pending steps available for inspection");note.open=false;
    check(rail().querySelectorAll('[data-kind="decision"]').length===1&&rail().querySelectorAll(".matter-decision-actions").length===1,"one exact decision on the same timeline");
    const actual=await (await nativeFetch("/api/employees/"+selectedBot+"/tasks/"+f.waitingTwo)).json();
    check(actual.status==="waiting"&&!actual.delivered,"reading a draft is not a decision, delivery or wake");
   }else if(waiting){
    const action=panel().querySelector(".personal-requests .matter-decision-actions");check(action?.querySelectorAll(".assist-option").length===2&&panel().querySelectorAll(".matter-decision-actions").length===1,"one original authorized form");
    check(!action.innerText.includes("确认选择并继续"),"single-click choices do not present a second confirm CTA");
    const crumb=rail().querySelector('[data-kind="decision"]');check(crumb?.querySelectorAll(".assist-option").length===2&&rail().querySelectorAll('[data-kind="decision"]').length===1,"the only timeline decision carries the two authorized choices");
   }else{
    await wait(()=>outputs().querySelectorAll(".content-link").length>=1,"published products available directly");check(!panel().querySelector(".personal-requests"),"unrelated attention not shown");
    if(!readonly){
     (await wait(()=>intents().querySelector('[data-current-intent="true"] .intent-link'),"current scoped intent")).click();await wait(()=>panel().querySelector(".opened .intent-original")&&contents().includes("验证入口清晰可见"),"exact intent inside the matter");check(requests.some(r=>r.path.endsWith("/active-intents")&&r.query.includes("exact=")&&r.status===200),"current source independently read");
     panel().querySelector(".return-record").click();(await wait(()=>outputs()?.querySelector(".content-link"),"back to original matter")).click();await wait(()=>panel().querySelector("article.opened")&&contents().includes("窄屏下的文字换行"),"real product from overview");panel().querySelector(".return-record").click();
    }else{check(!panel().querySelector('[aria-label="回复此事项"]')&&!panel().querySelector(".personal-requests"),"reader cannot reply or inherit other actor's request");}
    if(readonly){
     check(!intents().querySelector('[data-record-only="true"]'),"read-only recipient has no private archived intent");
     const denied=await nativeFetch("/api/employees/"+selectedBot+"/tasks/"+f.failed+"/matter-feed?lane=intent-records");
     check([403,404].includes(denied.status),"recipient cannot read original actor's former intent by raw id");
    }
    await wait(()=>outputs()?.querySelector(".content-link")&&rail()?.querySelector('li[data-status="running"]'),"return to original work");
   }
   result.textContent="PASS";return;
  }
  if(scenario.startsWith("compact-progress")){
   const revokeActivity=scenario.endsWith("revoke"),shared=scenario.endsWith("shared")||revokeActivity,rsi=scenario.endsWith("rsi");
   if(!rsi)check((await nativeFetch("/__matter_transition/compact-progress-fail",{method:"POST"})).ok,"actual retry failure status");
   const canonical=rsi?fixture.rsiMatter:(await (await nativeFetch("/api/employees/"+selectedBot+"/matters?view=directory&from="+fixture.compactRoot)).json()).focused?.id;
   check(canonical,"actual currently authorized matter identity");
   const target=await wait(()=>entry(canonical),"actual matter in the directory");
   await choose(target.dataset.matterId);await wait(()=>panel().querySelectorAll(".unified-timeline li[data-activity-task]").length>=(rsi?2:4),"actual related executions in primary progress");
   const list=()=>[...panel().querySelectorAll(".unified-timeline li[data-activity-task]")];
   const row=status=>list().find(e=>e.dataset.status===status);
   if(rsi){
    check(list().every(e=>e.innerText.includes("检查样例")&&!e.innerText.includes("专用检查")),"show actual RSI work, not plan or quiet scan");
   }else{
    check(row("running")?.querySelector("button.current")&&row("failed")?.querySelector(".milestone-dot.failed")&&row("done")?.querySelector(".milestone-dot.done"),"real status ink and blue running row");
    check(!row("failed").querySelector("button.current")&&!row("done").querySelector("button.current"),"terminal execution misleading blue");
    check(!row("done").innerText.includes("结果：基于："),"historical source relationship misrepresented as result");
    check(list().every((e,i)=>i===0||Number(list()[i-1].dataset.at)>=Number(e.dataset.at)),"execution status cannot override actual chronology");
    const done=row("done").querySelector(".event-record,.chain-item");check(shared?!done||done.disabled:!!done&&!done.disabled,"exact raw read capability, no raw IDs for shared");
    check(list().every(e=>!e.innerText.includes("已取得三项原始材料，正核对其中一项差异。"))||!shared,"private owner-only progress leaked");
    if(!shared){
     done.click();await wait(()=>contents().includes("原始网页产物已保存")&&contents().includes("只读执行记录"),"primary status row opens actual raw log in one click");
     history.back();await wait(()=>panel().querySelector(".unified-timeline")?.getClientRects().length,"back to same matter");
     if(innerWidth>=1280)check(document.querySelector(".employee-chat-layout")?.getClientRects().length,"desktop lost original chat");
    }
    check(panel().querySelectorAll('.feed li[data-kind="history_edge"]').length===2&&panel().querySelector('.feed li[data-kind="archive_report"]'),"real history edges and archived publication preserved");

   }
   if(revokeActivity){
    const deniedScope=fixture.compactRoot;
    check((await nativeFetch("/__matter_transition/compact-progress-revoke",{method:"POST"})).ok,"real member grant revoked");
    const response=await nativeFetch("/api/employees/"+selectedBot+"/matters?view=records&lane=activity&anchor="+deniedScope);
    check(response.status===403||response.status===404,"revoked reader can read statuses");
    await wait(()=>!document.querySelector(".unified-timeline li[data-activity-task]"),"revoked activity projection cleared");
   }
   check(!errors.length,"unexpected app error");result.textContent="PASS";return;
  }
  if(["record-direct","record-multiple","record-shared","record-late"].includes(scenario)){
   const readOnly=scenario==="record-shared",multiple=scenario==="record-multiple",late=scenario==="record-late";
   if(multiple)check((await nativeFetch("/__matter_transition/record-add-previous",{method:"POST"})).ok,"bind distinct earlier session");
   const target=multiple?await (async()=>{
    const canonical=(await (await nativeFetch("/api/employees/"+selectedBot+"/matters?view=directory&from="+fixture.compactRoot)).json()).focused?.id;
    check(canonical,"actual multiple-record canonical matter");
    return wait(()=>entry(canonical),"actual multiple-record matter");
   })():await wait(()=>entries().find(e=>e.textContent.includes("历史独立记录")),"accessible historical matter");
   await choose(target.dataset.matterId);const go=await wait(()=>button(panel(),"全部执行记录"),"exact record entry");
   const chat=document.querySelector(".employee-chat-layout"),scroller=panel().querySelector(".detail-scroll");
   // The new direct link is above the fold. Deliberately scroll actual history
   // instead of assuming the control must be offscreen for this return-path test.
   if(innerWidth===390&&scenario==="record-direct"&&scroller){
    await wait(()=>panel().querySelector(".unified-timeline"),"direct visible timeline");
    if(scroller.scrollHeight>scroller.clientHeight)scroller.scrollTop=Math.min(80,scroller.scrollHeight-scroller.clientHeight);
   }else go.scrollIntoView({block:"nearest"});
   const top=scroller?.scrollTop,idx=requests.length;
   if(late)holdRecheckQuery={path:"/api/employees/"+selectedBot+"/matters",query:"?view=records&anchor="+fixture.legacyId+"&lane=executions"};
   go.click();
   if(late){
    await wait(()=>recheckRelease,"real exact pointer response held");
    history.back();await wait(()=>button(panel(),"全部执行记录"),"cancel in-flight read to original matter");
    await choose(fixture.otherActiveMatter);(await wait(()=>button(panel(),"全部执行记录"),"switch to different matter")).click();
    await wait(()=>contents().includes("暂无可查看的执行记录"),"other task has no raw session");
    recheckRelease();await wait(()=>heldRecheckReceipt?.status===200,"original authorized but delayed response delivered");await new Promise(r=>setTimeout(r,100));
    check(!contents().includes("原始网页产物已保存")&&!requests.slice(idx).some(r=>r.path.endsWith("/sessions/"+fixture.directSession)),"ignored late response from old matter");
   }else if(readOnly){
    await wait(()=>contents().includes("暂无可查看的执行记录"),"private record fails closed");
    check(!panel().querySelector(".record-option")&&!requests.slice(idx).some(r=>r.path.includes("/sessions/")),"shared list disclosed raw session");
   }else if(multiple){
    await wait(()=>panel().querySelectorAll(".record-option").length===2,"two actual distinct targets including prior, no duplicate");
    check(!requests.slice(idx).some(r=>r.path.endsWith("/sessions/"+fixture.compactSession)),"multi selection prefetched transcript");
    const prev=[...panel().querySelectorAll(".record-option")].find(e=>e.textContent.includes("历史记录"));check(prev,"distinguish earlier same-title run");prev.click();
    await wait(()=>contents().includes("仅历史执行可见的真实日志"),"original selected session text, no confirmation");
    check((await nativeFetch("/__matter_transition/record-remove-previous",{method:"POST"})).ok,"actual binding removed while open");
    await wait(()=>!contents().includes("仅历史执行可见的真实日志")&&panel().querySelector(".record-option"),"removed link clears selected record on SSE");
   }else{
    await wait(()=>contents().includes("原始网页产物已保存")&&contents().includes("只读执行记录"),"one click shows actual transcript body");
    check(requests.slice(idx).some(r=>r.path.endsWith("/sessions/"+fixture.directSession)&&r.method==="GET")&&!panel().querySelector(".record-option"),"direct raw record without chooser");
    if(innerWidth>=1280)check(chat&&chat===document.querySelector(".employee-chat-layout")&&chat.getClientRects().length&&chat.getBoundingClientRect().right<=panel().getBoundingClientRect().left+1,"keep desktop chat visible left");
    history.back();await wait(()=>button(panel(),"全部执行记录")&&selectedEntry()?.dataset.matterId===target.dataset.matterId,"native back to original matter");if(scroller)check(scroller.scrollTop===top,"restore scroll");
   }
   check(!requests.slice(idx).some(r=>r.path.includes("/debug/")||r.path.includes("/tasks/")&&r.method!=="GET"),"no privileged/writable route");
   check(!errors.length,"unhandled errors");result.textContent="PASS";return;
  }
  if(scenario==="matter-attention-session-race"){
   const sample=fixture.attentionBots.session,side=()=>document.querySelector('.sidebar [data-sidebar-id="'+sample.bot+'"]'),badge=()=>side()?.querySelector(".count-action");
   await wait(()=>Number(badge()?.textContent.trim())===2,"two real original owner obligations");
   holdAttentionPath="/api/employees/"+sample.bot+"/matter-attention";
   check((await nativeFetch("/__matter_transition/matter-attention-session-refresh",{method:"POST"})).ok,"real status event triggers old recipient GET");
   await wait(()=>attentionHeld&&attentionHeld.body.needsAttention===2&&attentionRelease,"capture actual old authorized GET200 with both requests");
   document.querySelector('[aria-label="退出登录"]').click();
   await wait(()=>document.querySelector(".login-card"),"actual UI logged out");
   check((await nativeFetch("/__matter_transition/matter-attention-session-settle",{method:"POST"})).ok,"both old requests actually resolved while logged out");
   const fill=(sel,value)=>{const el=document.querySelector(sel);el.value=value;el.dispatchEvent(new Event("input",{bubbles:true}));};
   fill("#username",username);fill("#password",fixture.password);document.querySelector(".login-card .primary").click();
   await wait(()=>side()&&!badge(),"new real same-user login sees no old pending obligation");
   attentionRelease();await wait(()=>attentionArrived,"older authorized response delivered after same-user new login");
   await new Promise(r=>setTimeout(r,900));
   check(!badge(),"previous login's late GET must not recreate old personal reminder");
   geometry();result.textContent="PASS";return;
  }
  if(scenario.startsWith("matter-attention")){
   const sample=fixture.attentionBots[attentionSample],readonly=scenario.endsWith("readonly"),member=scenario.endsWith("member"),wide=innerWidth===1920;
   if(member)setTheme("ink-dark");
   await wait(()=>entry(sample.quiet)&&entry(sample.running)&&entry(sample.owner)&&entry(sample.member),"actual all authorized responsibility/status classes");
   const needs=()=>entries().filter(e=>e.dataset.attention==="human"),expected=readonly?[]:member?[sample.member]:[sample.owner,sample.ownerSecond];
   const sidebar=()=>document.querySelector('.sidebar [data-sidebar-id="'+sample.bot+'"]'),sideBadge=()=>sidebar()?.querySelector(".count-action");
   await wait(()=>sidebar(),"actual shared BOT sidebar");
   check(expected.length?Number(sideBadge()?.textContent.trim())===expected.length:!sideBadge(),"BOT sidebar must count only this reader's human-action matters, never global waiting rows");
   if(!expected.length)check(!sidebar().innerText.includes("项需要关注"),"ordinary/read-only work state mislabeled as user attention");
   check(needs().length===expected.length&&needs().every(e=>expected.includes(e.dataset.matterId)),"only the current reader's authentic human requests may receive urgent marking");
   check(entries().slice(0,expected.length).every(e=>e.dataset.attention==="human"),"actual personal attention is first in the server directory");
   const other=member?sample.owner:sample.member;
   check(entry(other).dataset.attention!=="human"&&!entry(other).innerText.includes("待你"),"other person's request appeared as this viewer's responsibility");
   const styleOf=(id,selector)=>getComputedStyle(entry(id).querySelector(selector));
   check(styleOf(sample.quiet,".entry-title").fontSize!==styleOf(sample.running,".entry-title").fontSize&&styleOf(sample.quiet,".entry-title").color!==styleOf(sample.running,".entry-title").color,"quiet history and active matter hierarchy not distinguished");
   check(entry(sample.quiet).dataset.attention!=="personal"&&entries().findIndex(e=>e.dataset.matterId===sample.running)<entries().findIndex(e=>e.dataset.matterId===sample.quiet),"old manually marked history is not an urgent reminder and cannot outrank ongoing work");
   check(!entry(sample.quiet).innerText.includes("已关注"),"old personal preference must not be shown as an attention state");
   if(expected.length)check(needs()[0].querySelector(".entry-attention")?.innerText.includes(member?"待你确认":"待你补充"),"personal reason visible separately from actual activity");
   await choose(sample.quiet);await wait(()=>panel().querySelector(".matter-heading"),"historical matter");
   check(!panel().querySelector(".attention-toggle")&&!panel().querySelector(".personal-requests"),"ordinary history must never prompt following");
   const legacyMenu=panel().querySelector('[aria-label="事项菜单"]');legacyMenu.click();
   await wait(()=>panel().querySelector(".detail-menu")?.innerText.includes("移除旧个人收藏"),"previous personal preference preserved only in secondary menu");legacyMenu.click();
   check(!requests.some(r=>r.method==="POST"&&r.path.endsWith("/matter-attention")),"reading must not change stored old preference");
   if(!directoryVisible()){panel().querySelector('[aria-label="返回事项列表"]').click();await wait(directoryVisible,"visible compact directory");}
   // There is now one timeline, not a separate attention card and an
   // actionless historical copy. The single authorized decision must be
   // directly operable at every viewport, and bound to its exact native event.
   const checkDecisionTable=node=>{
    const region=node.querySelector(".markdown-table");
    check(region&&region.querySelectorAll("thead th").length===13&&region.querySelectorAll("tbody tr").length===2&&region.querySelector("tbody tr:last-child td:last-child")?.textContent==="22","actual complete comparison is rendered");
    const r=region.getBoundingClientRect(),p=panel().getBoundingClientRect();
    check(region.tabIndex===0&&region.clientWidth>0&&region.scrollWidth>region.clientWidth&&r.left>=p.left-1&&r.right<=p.right+1,"comparison scrolls internally without leaving the matter panel");
    region.scrollLeft=region.scrollWidth;check(region.scrollLeft>0,"comparison columns remain reachable");region.scrollLeft=0;
    check(node.innerText.includes("请选择一项继续。"),"original comparison explanation retained");
   };
   const actualControls=async(matter,task,prompt,mode)=>{
    await choose(matter);
    await wait(()=>panel().querySelector(".personal-requests .matter-decision-actions"),"actual own original request in timeline");
    const nodes=[...panel().querySelectorAll('.unified-timeline [data-kind="decision"]')];
    const forms=[...panel().querySelectorAll(".matter-decision-actions")];
    const wrappers=[...panel().querySelectorAll(".personal-requests")];
    check(nodes.length===1&&forms.length===1&&wrappers.length===1&&nodes[0].contains(wrappers[0])&&wrappers[0].contains(forms[0])&&forms[0].getClientRects().length>0,"one visible decision node and one original form on the entire matter timeline");
    const marker=prompt.split("\n")[0];
    check(!panel().querySelector(".opened")&&forms[0].innerText.includes(marker)&&panel().querySelector(".matter-detail")?.innerText.split(marker).length===2,"exact original question is displayed once, without a second details page");
    if(mode==="answer")checkDecisionTable(forms[0]);
    const event=nodes[0].dataset.timelineKey,sourcePath="/api/employees/"+sample.bot+"/tasks/"+task+"/matter-feed?lane=timeline&unified=1&exact="+encodeURIComponent(event);
    const original=await nativeFetch(sourcePath);check(original.ok,"read the actual exact authorized decision");
    const {matterId,card}=await original.json();
    check(matterId===matter&&card?.task===task&&card.key===event&&card.text===prompt&&card.decision?.mode===mode&&/^[a-f0-9]{64}$/.test(card.decision.binding),"decision matches the original authorized task, question and binding");
    check(wrappers[0].getAttribute("aria-label").includes("需要关注"),"true personal attention reason on its original decision");
    return {form:forms[0],event,card,sourcePath};
   };
   const controlPosts=()=>requests.filter(r=>r.method==="POST"&&r.path.endsWith("/control"));
   const submitOriginal=async(button,source,matter,task,action,checkPayload)=>{
    const url=location.href,before=controlPosts().length;check(button&&!button.disabled,"exact original option is usable");
    button.click();
    const receipt=await wait(()=>controlPosts().slice(before).find(r=>r.status===200),"one click submits the original real decision successfully");
    const body=receipt.body,binding=body?.matterDecision;
    check(controlPosts().length===before+1&&receipt.path==="/api/employees/"+sample.bot+"/control"&&body?.id===task&&body.action===action&&
      binding?.matter===matter&&binding.anchor===task&&binding.event===source.event&&binding.binding===source.card.decision.binding&&checkPayload(body),"one POST carries the actual exact original event, authorization binding and choice");
    check(location.href===url,"answer must not open another task/record route");
    await wait(()=>entry(matter).dataset.attention!=="human"&&!panel().querySelector(".personal-requests,.matter-decision-actions"),"resolved blocker becomes read only");
    check(!panel().querySelector(".unified-timeline [data-kind=decision],.unified-timeline [data-kind=decision_reply]"),"settled question and actual reply are not matter overview milestones");
    const historyPath="/api/employees/"+sample.bot+"/tasks/"+task+"/matter-decisions?task="+encodeURIComponent(task);
    const originalHistory=await nativeFetch(historyPath);check(originalHistory.ok,"authorized original history still accessible");
    const originalCards=(await originalHistory.json()).cards;
    const prior=originalCards.find(c=>c.kind==="decision"&&!c.current),reply=originalCards.find(c=>c.kind==="decision_reply");
    check(prior&&reply&&!prior.decision&&reply.at>=prior.at&&prior.key!==reply.key,"actual original question and reply retained separately in original records");
    if(action==="answer")check(prior.text.includes("OWNER_CONCRETE_INPUT_ONLY")&&reply.text.includes("使用本地测试"),"exact original comparison/reply remains in history");
    const current=await nativeFetch(historyPath+"&current=1");check(current.ok&&!(await current.json()).cards.length,"read current blockers does not return answered history");
    const overview=await nativeFetch("/api/employees/"+sample.bot+"/tasks/"+task+"/matter-feed?lane=timeline&unified=1");
    check(overview.ok&&!(await overview.json()).cards.some(c=>c.kind==="clarification"&&c.answerNotice),"answer duplicate not a published matter milestone");
    await new Promise(r=>setTimeout(r,300));await nextTick();
    check(!panel().querySelector(".unified-timeline [data-kind=decision],.unified-timeline [data-kind=decision_reply]"),"async refresh must not revive answer group");
    check(controlPosts().length===before+1&&location.href===url,"settled request was not repeated or moved to another execution");
    const stale=await nativeFetch(source.sourcePath);check(stale.status===404,"settled exact decision cannot be revived");
   };
   if(!readonly&&!member){
    const source=await actualControls(sample.owner,sample.ownerTask,fixture.ownerDecisionQuestion,"answer");
    check(panel().innerText.includes("待你补充"),"true owner reason missing");
    const options=source.form.querySelectorAll(".assist-option");
    check(options.length===1&&options[0].innerText.includes("使用本地测试"),"exact original answer");
    const task=source.card.decision.task,expectedPrompt=task.attentionSeq?`attention:${task.attentionSeq}:${task.waitingAssist?.capturedAt??0}`:task.waitingAssist?.capturedAt??task.waiting??"";
    await submitOriginal(options[0],source,sample.owner,sample.ownerTask,"answer",body=>body.text==="使用本地测试"&&body.expectedPrompt===expectedPrompt&&
      body.assistChoice?.taskId===sample.ownerTask&&body.assistChoice.prompt===expectedPrompt&&body.assistChoice.refs?.length===1&&body.assistChoice.refs[0].index===0&&body.assistChoice.refs[0].key==="local");
    check(entry(sample.ownerSecond).dataset.attention==="human"&&entry(sample.quiet).dataset.attention!=="human","resolving one blocker must keep independent personal reminder without promoting old preference");
    await wait(()=>Number(sideBadge()?.textContent.trim())===1,"actual realtime sidebar after personal request resolves while another actor still needs approval");
   }else if(member){
    const source=await actualControls(sample.member,sample.memberTask,"MEMBER_CONCRETE_APPROVAL_ONLY","approval");
    check(!contents().includes("OWNER_CONCRETE_INPUT_ONLY"),"another member's own prompt appeared");
    const reject=source.form.querySelector("[data-decision-deny]");
    check(source.form.querySelectorAll(".decision-buttons button").length===2&&reject?.textContent.includes("拒绝"),"member sees the actual approval choices");
    await submitOriginal(reject,source,sample.member,sample.memberTask,"approve",body=>body.approved===false);
    check(entry(sample.owner).dataset.attention!=="human","member decline cannot acquire another actor's reminder");
    await wait(()=>!sideBadge(),"only own member approval was cleared");
   }else{
    await choose(sample.owner);await wait(()=>panel().querySelector(".unified-timeline"),"readonly sees the actual resolved timeline");
    check(!panel().querySelector(".personal-requests,.matter-decision-actions,.unified-timeline [data-kind=decision]")&&!contents().includes("OWNER_CONCRETE_INPUT_ONLY"),"readonly got personal action/private question");
    const denial=await nativeFetch("/api/employees/"+sample.bot+"/tasks/"+sample.ownerTask+"/matter-feed?lane=timeline&decisionTask="+sample.ownerTask);
    check([403,404].includes(denial.status)&&controlPosts().length===0,"readonly cannot retrieve the actual original decision or send a control");
   }
   if(!directoryVisible()){panel().querySelector('[aria-label="返回事项列表"]').click();await wait(directoryVisible,"return to new directory");}
   check(!requests.some(r=>r.method==="POST"&&r.path.endsWith("/messages")),"reading reminder sent an execution");
   geometry();result.textContent="PASS";return;
  }
  if(scenario.startsWith("desktop-side-panel")){
   const readonly=scenario.endsWith("readonly"),desktop=innerWidth>=1280;
   const chat=()=>document.querySelector(".employee-chat-layout"),visible=e=>!!e?.getClientRects().length;
   const input=()=>chat()?.querySelector(".chat-composer textarea"),scroll=()=>chat()?.querySelector(".chat-scroll");
   const text="原对话未发送草稿：右侧面板不影响输入";
   if(readonly){await wait(()=>entries().length,"authorized read-only matter list");check(!visible(chat())&&!navTab("对话"),"read-only gained private chat");await choose(fixture.sideMatter);await wait(()=>contents().includes("桌面真实产物"),"read-only current authorized publication");check(!panel().querySelector('[aria-label="回复此事项"]'),"read-only gained reply");result.textContent="PASS";return;}
   await wait(()=>input()&&scroll()?.scrollHeight>scroll()?.clientHeight+400&&chat().innerText.includes("真实历史对话"),"real chat and scrollable original messages");
   const original=chat(),composer=input(),scroller=scroll(),head=document.querySelector(".employee-header");
   const virtualReading=scenario==="desktop-side-panel-virtual";
   if(virtualReading){
    for(let n=0; n<8 && scroller.querySelector(".chat-older"); n++){
     scroller.scrollTop=400;await new Promise(r=>setTimeout(r,100));
     scroller.scrollTop=0;scroller.dispatchEvent(new Event("scroll"));
     await new Promise(r=>setTimeout(r,600));
     await wait(()=>!scroller.querySelector('.chat-older[aria-busy="true"]'),"actual earlier DM history page loaded");
    }
    check(!scroller.querySelector(".chat-older")&&scroller.querySelector(".virtual-spacer")&&scroller.querySelectorAll(".chat-row").length<120&&requests.filter(r=>r.query?.includes("before=")&&r.status===200).length>=2,"actual 180 persisted messages paged into virtual viewport (not all mounted)");
   }

   const full=original.getBoundingClientRect().width;
   composer.value=text;composer.dispatchEvent(new Event("input",{bubbles:true}));composer.focus();
   scroller.scrollTop=Math.round((scroller.scrollHeight-scroller.clientHeight)*.45);await new Promise(r=>setTimeout(r,virtualReading?500:100));
   const anchor=()=>[...scroller.querySelectorAll("[data-message-seq]")].find(e=>e.getBoundingClientRect().bottom>scroller.getBoundingClientRect().top+4&&e.getBoundingClientRect().top<scroller.getBoundingClientRect().bottom)?.dataset.messageSeq;
   const originalAnchor=anchor(),savedTop=scroller.scrollTop;check(savedTop>100&&originalAnchor,"actual chat history position");
   let customPanelWidth;
   navTab("事项").click();await wait(()=>entries().length&&entry(fixture.sideMatter),"real matter directory loaded");
   if(desktop){
    check(chat()===original&&visible(original),"desktop opening matters replaced the ongoing chat");
    check(input()===composer&&composer.value===text&&scroll()===scroller,"desktop matter remounted chat/composer");
    const chatBox=original.getBoundingClientRect(),panelBox=panel().getBoundingClientRect();
    check(chatBox.width<full-300&&chatBox.width>=410&&panelBox.width>=410&&chatBox.right<=panelBox.left+1,"desktop chat left and distinct right workspace");
    const shell=document.querySelector(".employee-conversation-surface").getBoundingClientRect().width;
    const sep=document.querySelector(".workspace-split-divider").getBoundingClientRect().width;
    const actual=document.querySelector(".employee-workspace-panel").getBoundingClientRect().width;
    const available=shell-sep, expected=Math.round(Math.min(Math.max(430,available-420),Math.max(430,available*(Math.sqrt(5)-1)/2)));
    check(Math.abs(actual-expected)<=2&&Math.abs(chatBox.width+actual-available)<=2,"default golden workspace partition must respect actual available width and minima: viewport="+innerWidth+" available="+available+" right="+actual+" expected="+expected+" left="+chatBox.width);
    check([...scroller.querySelectorAll("[data-message-seq]")].some(e=>e.dataset.messageSeq===originalAnchor&&e.getBoundingClientRect().bottom>scroller.getBoundingClientRect().top-40&&e.getBoundingClientRect().top<scroller.getBoundingClientRect().bottom+40),"resizing lost original visible chat history anchor");
    if(virtualReading){
     await new Promise(r=>setTimeout(r,300));
     check([...scroller.querySelectorAll("[data-message-seq]")].some(e=>e.dataset.messageSeq===originalAnchor&&e.getBoundingClientRect().bottom>scroller.getBoundingClientRect().top-40&&e.getBoundingClientRect().top<scroller.getBoundingClientRect().bottom+40),"virtual row anchor lost after actual remeasurement; old="+originalAnchor+", now="+anchor()+", top="+scroller.scrollTop);
    }
    check(document.activeElement===composer,"opening side view took focus away from unchanged composer");
    check(document.querySelector(".employee-header")===head,"common employee header remounted");
   }else check(!visible(chat()),"mobile should use standalone full-width matter view");
   const entryTitle=entry(fixture.sideMatter).querySelector(".entry-title");
   check(Number(getComputedStyle(entryTitle).fontWeight)<=550,"matter directory title overly heavy");
   await choose(fixture.sideMatter);await wait(()=>contents().includes("桌面真实产物"),"actual right matter detail and publication");
   check(Number(getComputedStyle(panel().querySelector(".matter-heading h2")).fontWeight)<=600,"matter detail title overly heavy");
   const reply=await wait(()=>panel().querySelector('[aria-label="回复此事项"]'),"existing exact matter reply");reply.value="原事项未发送草稿";reply.dispatchEvent(new Event("input",{bubbles:true}));
   if(desktop){
    const sep=document.querySelector('[aria-label="调整对话与工作区宽度"]');
    check(sep&&sep.getAttribute("role")==="separator","resize handle missing");
    const before=original.getBoundingClientRect().width;
    const growChat=before<=435; // Narrow desktop may already be at the 420px minimum.
    const direction=growChat?"ArrowRight":"ArrowLeft";
    sep.focus();result.textContent="press-key:"+direction+":desktop-side-panel";
    await wait(()=>growChat?original.getBoundingClientRect().width>before+8:original.getBoundingClientRect().width<before-8,"actual keyboard resize failed");result.textContent="pending";
    customPanelWidth=document.querySelector(".employee-workspace-panel").getBoundingClientRect().width;
    check(document.activeElement===sep&&composer.value===text&&reply.value==="原事项未发送草稿","resize lost either draft/focus");
   }
   navTab("产物").click();const artifacts=await wait(()=>document.querySelector(".bot-artifacts"),"actual artifact workspace");
   if(desktop)check(Math.abs(document.querySelector(".employee-workspace-panel").getBoundingClientRect().width-customPanelWidth)<2,"switching panels reset user's custom split");
   const row=await wait(()=>[...artifacts.querySelectorAll("li[data-artifact-key]")].find(e=>e.innerText.includes("桌面真实产物")),"actual artifact directory list");
   check(visible(chat())===desktop&&input()===composer&&composer.value===text,"artifact selection changed chat availability/draft");
   if(!artifacts.querySelector(".artifact-detail-panel[data-selected-artifact-key]"))row.querySelector(".artifact-opening").click();
   await wait(()=>artifacts.querySelector(".artifact-detail-panel .artifact-opened")?.innerText.includes("实际产物：在同一事项"),"genuine artifact exact detail pane");
   check(visible(artifacts.querySelector(".artifact-column"))===(artifacts.getBoundingClientRect().width>=760),"artifact list/detail actual width arrangement");
   check(button(artifacts.querySelector(".artifact-opened"),"批注")&&button(artifacts.querySelector(".artifact-opened"),"导出"),"original artifact toolbar lost");
   if(virtualReading){
    check(scroller.querySelector(".virtual-spacer")&&anchor(),"virtual history remains live after artifact navigation");
    result.textContent="PASS";return;
   }
   if(scenario==="desktop-side-panel-artifacts"){
    check(artifacts.getBoundingClientRect().width<760||artifacts.querySelector(".artifact-column").getBoundingClientRect().right<=artifacts.querySelector(".artifact-detail-panel").getBoundingClientRect().left+1,"wide artifacts directory and independent exact detail not side by side");
    const source=artifacts.querySelector(".artifact-detail-panel").dataset.selectedArtifactKey;
    const liveWidth=innerWidth,liveText="右侧产物已打开时到达的真实对话回复 "+liveWidth;
    const oldAnchor=anchor(),oldTop=scroller.scrollTop;
    check(oldAnchor&&oldTop>100,"actual conversation retained historical reading position before new reply");
    composer.focus();check((await nativeFetch("/__matter_transition/desktop-side-chat-reply-"+liveWidth,{method:"POST"})).ok,"actual persisted reply");
    await wait(()=>original.innerText.includes(liveText),"left conversation receives persisted reply immediately while viewing artifact");
    check(chat()===original&&input()===composer&&document.activeElement===composer&&composer.value===text,"live reply lost editable draft/focus");
    check([...scroller.querySelectorAll("[data-message-seq]")].some(e=>e.dataset.messageSeq===oldAnchor&&e.getBoundingClientRect().bottom>scroller.getBoundingClientRect().top-40&&e.getBoundingClientRect().top<scroller.getBoundingClientRect().bottom+40),"live reply reset old reading anchor");
    check(artifacts.querySelector(".artifact-detail-panel").dataset.selectedArtifactKey===source&&artifacts.querySelector(".artifact-opened")?.innerText.includes("实际产物：在同一事项"),"live reply changed exact artifact selection");
    const shell=document.querySelector(".employee-conversation-surface"),oldStyle=shell.style.maxWidth;shell.style.maxWidth="800px";
    await wait(()=>!original.getClientRects().length&&artifacts.querySelector(".artifact-detail-panel")?.dataset.selectedArtifactKey===source,"narrow layout keeps the same exact opened artifact");
    shell.style.maxWidth=oldStyle;
    await wait(()=>original.getClientRects().length&&input()===composer&&composer.value===text&&artifacts.querySelector(".artifact-detail-panel")?.dataset.selectedArtifactKey===source,"restoring split keeps same conversation and exact artifact");
    result.textContent="PASS";return;
   }
   if(artifacts.getBoundingClientRect().width<760){artifacts.querySelector('[aria-label="返回产物列表"]').click();await wait(()=>visible(artifacts.querySelector(".artifact-column")),"compact true back to artifact directory");}
   navTab("意图").click();await wait(()=>document.querySelector(".bot-artifacts")?.innerText.includes("桌面当前真实意图"),"actual current intent workspace");
   check(visible(chat())===desktop&&input()===composer&&composer.value===text,"intent selection changed chat availability/draft");
   if(desktop){const close=document.querySelector('[aria-label="关闭右侧工作区"]');check(close,"no explicit close control");close.click();}
   else navTab("对话").click();
   await wait(()=>visible(chat())&&input()===composer&&composer.value===text&&original.getBoundingClientRect().width>=full-1,"closing workspace did not restore original conversation");
   await wait(()=>scroll()===scroller&&scroller.scrollTop>100,"restoring original chat lost its scroll");
   check(document.querySelector(".employee-header")===head,"closing workspace remounted common header");
   navTab("事项").click();await wait(()=>entry(fixture.sideMatter),"reopen actual matter");await choose(fixture.sideMatter);
   await wait(()=>panel()?.querySelector('[aria-label="回复此事项"]')?.value==="原事项未发送草稿","reopening workspace lost original same-matter reply draft");
   check(!requests.some(r=>r.method==="POST"&&r.path.endsWith("/messages")),"opening panels sent a real task/message");
   if(scenario==="desktop-side-panel-switch"){
    const other=await wait(()=>[...document.querySelectorAll(".employee-item")].find(e=>e.getClientRects().length&&e.innerText.includes("事项布局测试")),"other actual Bot visible");
    other.click();await wait(()=>document.querySelector(".employee-header")?.innerText.includes("事项布局测试")&&visible(chat())&&input(),"actual Bot switch");
    check(!input().value.includes(text)&&!panel()?.getClientRects().length,"previous Bot draft or pane exposed in independent Bot");
    const back=await wait(()=>[...document.querySelectorAll(".employee-item")].find(e=>e.getClientRects().length&&e.innerText.includes("桌面双栏测试")),"prior actual Bot available");
    back.click();await wait(()=>document.querySelector(".employee-header")?.innerText.includes("桌面双栏测试")&&input()?.value===text&&scroll()?.scrollTop>100,"prior confirmed chat draft and reading position restored on returning");
    navTab("事项").click();await wait(()=>entry(fixture.sideMatter)&&visible(chat()),"prior Bot side workspace reopened independently");
   }
   geometry();result.textContent="PASS";return;
  }
  if(scenario.startsWith("workspace-unread")){
   const readonly=scenario.endsWith("readonly"),dot=label=>!!navTab(label)?.querySelector(".workspace-update-dot");
   const state=()=>["事项","产物","意图"].map(dot);
   await wait(()=>dot("产物")&&dot("意图"),"actual authorized initial updates must display on inactive tabs");
   if(readonly){await wait(()=>panel()?.querySelector(".matter-directory-item"),"readonly actual directory");if(dot("事项"))await choose(entries()[0].dataset.matterId);await wait(()=>!dot("事项"),"readonly actual viewed matter acknowledges only own matter");}
   else check(dot("事项"),"actual inactive matter update not shown");
   const rects=()=>["事项","产物","意图"].map(label=>navTab(label).getBoundingClientRect().width);
   const widths=rects();
   navTab("产物").click();await wait(()=>!dot("产物")&&document.body.innerText.includes("真实更新资料"),"actual artifact page cleared only its receipt");
   check(dot("意图")&&(!readonly?dot("事项"):!dot("事项")),"artifact view cleared another lane");
   navTab("意图").click();await wait(()=>!dot("意图")&&document.body.innerText.includes("新有效目标"),"actual active intent page cleared its receipt");
   navTab("事项").click();await wait(()=>panel()?.innerText.includes("真实工作区更新")&&entries().length,"actual matter directory");if(dot("事项")&&!detailVisible())await choose(entries()[0].dataset.matterId);await wait(()=>!dot("事项"),"actual matter read acknowledged current head");
   check(rects().every((x,i)=>Math.abs(x-widths[i])<1),"unread dot altered tab widths");
   if(scenario==="workspace-unread-matter"){
     const original=entries().find(row=>row.textContent.includes("真实工作区更新"));
     check(original,"original actual matter directory row");
     const originalId=original.dataset.matterId;
     await choose(originalId);
     const wide=innerWidth===1920;
     check(directoryVisible()===wide&&detailVisible(),"actual matter directory visibility in compact vs wide split");
     const start=requests.length;
     // A visible directory may ACK before the separately refreshed header GET.
     if(wide)holdUnreadState=true;
     check((await nativeFetch("/__matter_transition/workspace-unread-"+unreadSample+"-publish",{method:"POST"})).ok,"actual independent matter publication");
     const latest=await wait(()=>requests.slice(start).find(r=>r.newMatter&&r.matterReceipt),"new matter receipt projected by actual directory");
     await wait(()=>entries().some(e=>e.textContent.includes("真实新增结果")),"actual projected newest matter");
     const acked=()=>requests.some(r=>r.body?.token===latest.matterReceipt&&r.body?.tab==="intent"&&r.status===200);
     const checkPersisted=async()=>{
      const persisted=await nativeFetch("/api/employees/"+encodeURIComponent(selectedBot)+"/workspace-updates");
      const saved=await persisted.json();
      check(persisted.ok&&saved.tabs?.intent===false&&saved.tabs?.artifacts===true&&saved.tabs?.intentions===false,"real persisted independent lanes after exact matter ACK: "+JSON.stringify(saved));
     };
     if(wide){
      await wait(acked,"visible wide matter directory must acknowledge its exact rendered receipt");
      check(selectedEntry()?.dataset.matterId===originalId&&contents().includes("原始资料已经实际发布"),"wide read receipt changed selected old matter");
      await checkPersisted();
      await wait(()=>unreadStateReleases.length>0,"real header status GET completed while awaiting its delivery");
      holdUnreadState=false;unreadStateReleases.splice(0).forEach(resolve=>resolve());
     }else{
      await wait(()=>dot("事项")&&dot("产物"),"new matter badge remains unread while old detail open");
      await new Promise(r=>setTimeout(r,150));check(!acked()&&!directoryVisible(),"hidden matter directory must not consume its unread receipt");
      panel().querySelector('[aria-label="返回事项列表"]').click();
      await wait(()=>directoryVisible()&&entries().some(e=>e.innerText.includes("真实新增结果")),"actual newest matter directory returned");
      await wait(()=>acked()&&!dot("事项"),"revealed matter directory must clear its exact rendered receipt");
     }
     // The ACK response does not itself update the header: require the full
     // independently refreshed state, not the previously absent matter dot.
     await wait(()=>acked()&&!dot("事项")&&dot("产物")&&!dot("意图"),"exact matter ACK and independent artifact/intent badges converge");
     await checkPersisted();
     check(requests.slice(start).filter(r=>r.path.endsWith("/workspace-updates")&&r.method==="POST"&&r.status===200).every(r=>r.body?.tab==="intent"),"viewing the matter acknowledged another workspace");
     check(!dot("事项")&&dot("产物")&&!dot("意图"),"independent artifact/intent badges unchanged after genuine server readback");
     if(wide)check(selectedEntry()?.dataset.matterId===originalId&&contents().includes("原始资料已经实际发布"),"header convergence changed selected old matter");
     result.textContent="PASS";return;
   }
   navTab(readonly?"意图":"对话").click();
   const change=async action=>check((await nativeFetch("/__matter_transition/workspace-unread-"+unreadSample+"-"+action,{method:"POST"})).ok,"real update transition");
   const before=requests.filter(r=>r.path.endsWith("/workspace-updates")&&r.method==="GET").length;
   await change("quiet");await wait(()=>requests.filter(r=>r.path.endsWith("/workspace-updates")&&r.method==="GET"&&r.status===200).length>before,"actual SSE quiet event read");
   await new Promise(r=>setTimeout(r,180));check(state().every(x=>!x),"internal queue/progress falsely marked unread");
   await change("publish");await wait(()=>dot("事项")&&dot("产物")&&!dot("意图"),"new genuine publication updates exactly two inactive lanes");
   check(rects().every((x,i)=>Math.abs(x-widths[i])<1),"new dot changes navigation width");
   check(requests.some(r=>r.path.endsWith("/workspace-updates")&&r.method==="POST"&&r.status===200),"no actual durable read receipt");
   if(!readonly&&innerWidth>=1280){
    navTab("产物").click();
    const artifacts=await wait(()=>document.querySelector(".bot-artifacts"),"real right artifact workspace");
    const oldRow=await wait(()=>[...artifacts.querySelectorAll("li[data-artifact-key]")].find(e=>e.innerText.includes("真实更新资料")),"original actual artifact row");
    await wait(()=>!dot("产物"),"visible artifact directory acknowledged prior publication");
    oldRow.querySelector(".artifact-opening").click();
    await wait(()=>artifacts.querySelector(".artifact-opened")?.innerText.includes("原始资料已经实际发布"),"selected original exact artifact");
    const source=artifacts.querySelector(".artifact-detail-panel").dataset.selectedArtifactKey;
    const directory=artifacts.querySelector(".artifact-column"),wide=directory.getClientRects().length>0;
    check(wide===(innerWidth===1920),"expected actual compact and wide right panel surfaces, width="+innerWidth+" actual="+artifacts.getBoundingClientRect().width);
    const composer=document.querySelector(".chat-composer textarea"),draft="左会话草稿不因角标清空";
    composer.value=draft;composer.dispatchEvent(new Event("input",{bubbles:true}));composer.focus();
    await change("publishAgain");
    const latest=await wait(()=>requests.find(r=>r.third&&r.updateReceipt),"actual server returned newest authorized update receipt");
    await wait(()=>[...directory.querySelectorAll("li[data-artifact-key]")].some(e=>e.textContent.includes("第三份真实资料")),"actual background projection includes newer publication");
    check(artifacts.querySelector(".artifact-detail-panel").dataset.selectedArtifactKey===source&&artifacts.querySelector(".artifact-opened")?.innerText.includes("原始资料已经实际发布"),"background update replaced existing exact artifact");
    const acked=()=>requests.some(r=>r.body?.token===latest.updateReceipt&&r.body?.tab==="artifacts"&&r.status===200);
    await wait(()=>dot("事项"),"new public matter remains unread in another surface");
    if(wide){await wait(acked,"visible directory beside opened detail acknowledges newest rendered head");await wait(()=>!dot("产物"),"actual read receipt cleared artifact badge");}
    else{
     await wait(()=>dot("产物"),"hidden directory never acknowledges a new result while reading old artifact");
     await new Promise(r=>setTimeout(r,160));check(dot("产物")&&!acked(),"hidden result was erroneously marked read");
     artifacts.querySelector('[aria-label="返回产物列表"]').click();
     await wait(()=>directory.getClientRects().length&&acked()&&!dot("产物"),"actual return to directory acknowledges newest previously hidden result");
    }
    if(wide)check(artifacts.querySelector(".artifact-detail-panel").dataset.selectedArtifactKey===source&&artifacts.querySelector(".artifact-opened")?.innerText.includes("原始资料已经实际发布"),"new badge update changed the chosen exact original artifact");
    check(composer.value===draft&&(!wide||document.activeElement===composer),"automatic read acknowledgement stole focus or draft");
    check(!dot("意图"),"ordinary publication lit unrelated intention lane");
   }
   check(!errors.length,"uncaught real app errors");result.textContent="PASS";return;
  }
  if(scenario.startsWith("active-order")){
    const readonly=scenario.endsWith("readonly"),id=fixture.orderMatter,waitId=fixture.orderWaitingMatter;
    await wait(()=>entries().length>=30&&entry(id)&&entry(waitId),"old active descendant must appear in initial authorized directory");
    check(entries()[0].dataset.matterId===id&&entries()[1].dataset.matterId===waitId,"true running and waiting matters must lead newer completed history");
    check(!requests.some(r=>r.path.endsWith("/matters")&&r.query.includes("before=")),"user had to open more history to find active matter");
    check(entries().filter(row=>row.dataset.matterId===id).length===1,"root+child duplicate matter");
    if(scenario==="active-order-directory"){check(directoryVisible()&&!detailVisible(),"mobile default actual directory");geometry();result.textContent="PASS";return;}
    await choose(id);await wait(()=>contents().includes("真实旧事结果")&&panel().querySelector(".matter-status")?.innerText==="正在推进","completed anchor has actual active child");
    const reply=()=>panel().querySelector('[aria-label="回复此事项"]');
    if(readonly){check(!reply(),"shared readonly acquired reply permission");result.textContent="PASS";return;}
    const input=await wait(reply,"actual selected owner reply draft");input.value="原事项本地未发送草稿";input.dispatchEvent(new Event("input",{bubbles:true}));
    const transition=async state=>check((await nativeFetch("/__matter_transition/active-order-"+state,{method:"POST"})).ok,"actual active member transition");
    await transition("queued");await wait(()=>panel().querySelector(".matter-status")?.innerText==="尚待开始"&&selectedEntry()?.dataset.matterId===id,"waiting resource keeps selected active matter");
    check(reply()?.value==="原事项本地未发送草稿"&&contents().includes("真实旧事结果"),"active resort lost selected matter draft/history");
    await transition("done");await wait(()=>panel().querySelector(".matter-status")?.innerText==="当前未运行"&&selectedEntry()?.dataset.matterId===id,"selected old matter remains available after last child completes");
    check(reply()?.value==="原事项本地未发送草稿"&&contents().includes("真实旧事结果"),"completed transition lost selected history/draft");
    if(!directoryVisible()){panel().querySelector('[aria-label="返回事项列表"]').click();await wait(directoryVisible,"same directory after selected matter");}
    check(entries()[0].dataset.matterId===waitId,"completed matter still pinned above active");
    for(let n=0;n<6&&button(panel(),"更多事项");n++){const before=entries().length;button(panel(),"更多事项").click();await wait(()=>entries().length>before||!button(panel(),"更多事项"),"actual terminal continuation page");}
    check(entries().length===36&&new Set(entries().map(row=>row.dataset.matterId)).size===36,"active and finished matter pages must not omit or duplicate canonical rows");
    await transition("running");await wait(()=>entry(id)&&entries()[0].dataset.matterId===id,"actual restarted child returns root to first page");
    await choose(id);await wait(()=>reply()?.value==="原事项本地未发送草稿"&&contents().includes("真实旧事结果"),"same matter restored draft when returning to live group");
    geometry();result.textContent="PASS";return;
  }
  if(scenario==="refresh-remove-recheck-slot"){
    await wait(()=>entry(removed.matter),"actual root with two child step revisions");await choose(removed.matter);
    const row=await wait(()=>[...panel().querySelectorAll('.feed li[data-kind="step"]')].find(x=>x.innerText.split("\n").includes("模型目录")),"actual child publication");
    row.querySelector(".milestone-link").click();const open=()=>panel().querySelector("article.opened");
    await wait(()=>open()?.innerText.includes("六种模型已核对")&&!button(open(),"上一版")?.disabled,"actual current child revision");
    holdNext=true;button(open(),"上一版").click();await wait(()=>held,"old child V1 held");
    const late=heldExactReceipt,headCount=()=>requests.filter(r=>r.path.endsWith("/matter-feed")&&!r.query.includes("exact=")).length,n=headCount();
    check((await nativeFetch("/__matter_transition/refresh-remove-recheck-wait",{method:"POST"})).ok,"actual same source wait update");
    await wait(()=>headCount()>n&&panel().getAttribute("aria-busy")==="false","actual new authorized feed committed");
    holdRecheckQuery={path:late.path,query:late.query};release();await wait(()=>heldRecheckReceipt,"fresh authorized V1 held after recheck");
    check((await nativeFetch("/__matter_transition/"+scenario,{method:"POST"})).ok,"actual child removed while fresh old version in flight");
    await wait(()=>!open()&&!panel().innerText.includes("模型目录")&&panel().innerText.includes("官网套餐清单")&&panel().getAttribute("aria-busy")==="false","removed actual source absent, independent root retained");
    const obsolete=heldRecheckReceipt;recheckRelease();await wait(()=>obsolete.status===200,"fresh formerly authorized V1 physically returned after deletion");
    await wait(()=>requests.some(r=>r!==obsolete&&r.path===obsolete.path&&r.query===obsolete.query&&r.status===404),"changed source requires newly authorized exact check and the real deleted original is denied");
    await nextTick();await nextTick();check(!open()&&!panel().innerText.includes("旧版目录原始内容"),"fresh but superseded old V1 revived the removed source");
    result.textContent="PASS";return;
  }
  if(removed){
    const artifact=scenario==="refresh-remove-artifact-slot",opened=scenario==="refresh-remove-opened-slot",area=()=>artifact?document.querySelector(".bot-artifacts"):panel();
    if(!artifact){await wait(()=>entry(removed.matter),"actual removal-test root matter");await choose(removed.matter);}
    const find=()=>[...area()?.querySelectorAll(artifact?"li[data-artifact-key]":'.feed li[data-kind="step"]')||[]].find(r=>r.innerText.split("\n").includes("模型目录"));
    const source=await wait(()=>find(),"actual removable child publication");
    if(!opened)holdNext=true;
    source.querySelector(artifact?".artifact-opening":".milestone-link").click();
    if(opened){await wait(()=>area().querySelector("article.opened")?.innerText.includes("六种模型已核对"),"child source genuinely opened before deletion");failRemovedExact=true;}
    else await wait(()=>held,"real exact authorized child result held");
    check((await nativeFetch("/__matter_transition/"+scenario,{method:"POST"})).ok,"actual authorized removal of child task");
    const shown=()=>area().querySelector(artifact?".artifact-opened":"article.opened");
    if(opened){await wait(()=>failedRemovedReceipt?.status===404,"actual source now denied; synthetic transport loss");
      await wait(()=>!shown()&&area().innerText.includes("官网套餐清单")&&!find(),"removed source cannot survive a transient failed exact recheck");
    }else{
      await wait(()=>!find()&&area()?.innerText.includes("官网套餐清单"),"removed slot gone; independent actual root remains");
      const late=heldExactReceipt;release();await wait(()=>late.status===200,"old authorized step physically returned");
      if(!artifact)await wait(()=>requests.some(r=>r!==late&&r.path===late.path&&r.query===late.query&&r.status===404),"new authorized exact read denies removed child");
      await nextTick();await nextTick();check(!shown()&&!area().innerText.includes("六种模型已核对"),"late exact answer must not resurrect removed publication");
    }
    result.textContent="PASS";return;
  }
  if(scenario==="refresh-pending-older"){
    await wait(()=>entry(fixture.revisionMatter),"actual report matter");await choose(fixture.revisionMatter);
    const source=await wait(()=>[...panel().querySelectorAll(".feed li[data-kind]")].find(r=>r.dataset.kind==="report"),"actual current publication");
    source.querySelector(".milestone-link").click();const open=()=>panel().querySelector("article.opened");
    await wait(()=>open()?.innerText.includes(fixture.revisionBodies[2])&&!button(open(),"上一版")?.disabled,"real current published detail");
    holdNext=true;button(open(),"上一版").click();await wait(()=>held,"real exact historical original response held");
    const late=heldExactReceipt,heads=()=>requests.filter(r=>r.path.endsWith("/matter-feed")&&!r.query.includes("exact=")),n=heads().length;
    check((await nativeFetch("/__matter_transition/resource-wait-queued",{method:"POST"})).ok,"actual waiting-state update");
    await wait(()=>heads().length>n&&heads().at(-1)?.status===200&&panel().querySelector(".matter-status")?.innerText==="尚待开始"&&panel().getAttribute("aria-busy")==="false","actual authorized projection fully committed while historical V2 held");
    holdRecheckQuery={path:late.path,query:late.query};release();await wait(()=>late.status===200,"old exact historical response returned");
    await wait(()=>heldRecheckReceipt,"actual fresh V2 exact recheck held");
    const repeated=heads().length;
    check((await nativeFetch("/__matter_transition/resource-wait-running",{method:"POST"})).ok,"second genuine resource state update during V2 recheck");
    await wait(()=>heads().length>repeated&&heads().at(-1)?.status===200&&panel().querySelector(".matter-status")?.innerText==="正在推进"&&panel().getAttribute("aria-busy")==="false","second same-source projection committed before fresh V2 response");
    check(open()?.innerText.includes(fixture.revisionBodies[2]),"same current V3 remains visible while selection is pending");
    recheckRelease();await wait(()=>heldRecheckReceipt.status===200,"physically returned fresh V2 recheck");
    await wait(()=>open()?.innerText.includes(fixture.revisionBodies[1]),"genuine historical V2 selected even after two committed same-source wait refreshes");
    check(requests.filter(r=>r.path===late.path&&r.query===late.query).length===2,"ordinary same-source refresh should reuse the one authorized historical recheck");
    check(!open().innerText.includes(fixture.revisionBodies[2]),"immutable originals mixed");
    check((await nativeFetch("/__matter_transition/resource-wait-done",{method:"POST"})).ok,"restore synthetic status");result.textContent="PASS";return;
  }
  if(scenario==="responsive-tag-long"){
    await wait(()=>entry(fixture.responsiveMatterB),"actual tagged matter");await choose(fixture.responsiveMatterB);
    const heading=()=>panel().querySelector(".matter-heading"),tag=()=>heading()?.querySelector(".item-tag"),status=()=>heading()?.querySelector(".matter-status");
    await wait(()=>tag()?.innerText==="#修订组","actual ordinary tag");
    check(Math.abs(status().getBoundingClientRect().top-tag().getBoundingClientRect().top)<4,"ordinary actual tag must share compact status row");
    check((await nativeFetch("/__matter_transition/responsive-tag-long",{method:"POST"})).ok,"actual long source tag update");
    await wait(()=>tag()?.innerText==="#"+fixture.longActualTag,"read actual full long tag on same selected matter");
    check(heading().scrollWidth<=heading().clientWidth+1&&tag().getBoundingClientRect().right<=heading().getBoundingClientRect().right+1,"long actual tag overflows selected matter");
    check(!document.querySelector(".employee-header").innerText.includes("#"+fixture.longActualTag),"actual tag incorrectly duplicated into BOT heading");
    geometry();
    check((await nativeFetch("/__matter_transition/responsive-tag-reset",{method:"POST"})).ok,"restore actual short tag");
    await wait(()=>tag()?.innerText==="#修订组","restored short actual tag");
    if(!directoryVisible()){panel().querySelector('[aria-label="返回事项列表"]').click();await wait(directoryVisible,"open original directory");}
    const untagged=entries().find(row=>row.innerText.includes("其他独立事项")&&!row.querySelector(".item-tag"));check(untagged,"actual untagged matter missing");
    await choose(untagged.dataset.matterId);await wait(()=>heading()?.querySelector("h2")?.innerText.includes("其他独立事项")&&status(),"actual untagged selected matter");
    check(!tag(),"untagged selected matter borrowed current active tag");geometry();result.textContent="PASS";return;
  }
  if(scenario==="refresh-ended-intent"){
    await wait(()=>entry(fixture.intentMatter),"actual two-current-task matter");await choose(fixture.intentMatter);
    const original=await wait(()=>[...panel().querySelectorAll('.feed li[data-kind="intent"]')].find(r=>r.innerText.includes("甲历史意图")),"actual accepted historical intention while its task is active");
    holdNext=true;original.querySelector(".milestone-link").click();await wait(()=>held,"real old exact intention response held");
    check((await nativeFetch("/__matter_transition/intent-finish-a",{method:"POST"})).ok,"actual A terminal transition");
    await wait(()=>![...panel().querySelectorAll('[data-current-intent="true"]')].some(r=>r.innerText.includes("甲历史意图"))&&contents().includes("乙当前验收"),"terminal A not current; unrelated active B retained");
    const old=heldExactReceipt;release();await wait(()=>old.status===200,"real old pre-terminal HTTP response returned");await nextTick();await nextTick();
    check(!panel().querySelector("article.opened")&&![...panel().querySelectorAll('[data-current-intent="true"]')].some(r=>r.innerText.includes("甲历史意图")),"late old exact response must not revive finished A");
    check((await nativeFetch("/__matter_transition/intent-restore-a",{method:"POST"})).ok,"restore independent active intent fixture");
    result.textContent="PASS";return;
  }
  if(scenario.startsWith("refresh-paged")){
    const artifact=scenario==="refresh-paged-artifact",area=()=>artifact?document.querySelector(".bot-artifacts"):panel();
    if(!artifact){await wait(()=>entry(fixture.responsiveMatterA),"actual long matter directory");await choose(fixture.responsiveMatterA);}
    const rows=()=>artifact?[...area().querySelectorAll("li[data-artifact-key]")]:[...area().querySelectorAll(".feed li[data-kind]")];
    const text=()=>area()?.innerText||"",more=()=>button(area(),artifact?"更早的产物":"更早的进展");
    const hasTitle=(title)=>rows().some(r=>artifact?r.querySelector(".artifact-title")?.textContent.trim()===title:r.innerText.split("\n").includes(title));
    await wait(()=>text().includes("甲产物 27")&&more(),"actual first page of long published artifacts");
    check(!text().includes("甲产物 1\n"),"fixture must require a second page");more().click();
    await wait(()=>hasTitle("甲产物 1"), "actual oldest already visited publication");
    const original=rows().map(r=>r.dataset.artifactKey||r.querySelector("button")?.getAttribute("aria-label")||r.innerText).sort();
    const scroll=artifact?area():area().querySelector(".detail-scroll");
    if(artifact){const first=rows().find(r=>r.querySelector(".artifact-title")?.textContent.trim()==="甲产物 1");await openArtifactRow(first);await wait(()=>artifactOpenedFor(first)?.innerText.includes("甲的实际结果 1。"),"older already visited artifact opened");}
    else{scroll.scrollTop=Math.max(100,scroll.scrollHeight/3);await nextTick();}
    const top=scroll.scrollTop,feed=artifact?"/artifact-feed":"/matter-feed",count=()=>requests.filter(r=>r.path.endsWith(feed)&&!r.query.includes("exact=")).length,before=count();
    holdRefreshHead=true;check((await nativeFetch("/__matter_transition/refresh-paged-queued",{method:"POST"})).ok,"actual status update");await wait(()=>held,"live refresh of already visited range");
    check(hasTitle("甲产物 1"),"older visited publication disappeared while refreshing");
    release();await wait(()=>count()>=before+2&&requests.filter(r=>r.path.endsWith(feed)&&!r.query.includes("exact=")).at(-1)?.status===200,"actual refreshed second page");
    await wait(()=>hasTitle("甲产物 1")&&hasTitle("甲产物 27"),"both genuine publication pages retained");
    check(rows().length>=original.length,"previously visited publication page dropped");
    if(artifact){check(area().querySelector(".artifact-opened")?.innerText.includes("甲的实际结果 1。"),"older expanded artifact did not retain its exact source");
      await artifactDirectoryVisible();check(area().querySelector(".artifact-column")?.getClientRects().length&&hasTitle("甲产物 1")&&hasTitle("甲产物 27"),"both actual already-visited pages remain navigable after returning from older details");
      check(text().includes("甲产物 1")&&text().includes("甲产物 27"),"older or newer publication no longer visibly rendered in actual directory");}
    else check(Math.abs(scroll.scrollTop-top)<12,"same scope refresh unexpectedly reset scroll position");
    check((await nativeFetch("/__matter_transition/refresh-paged-running",{method:"POST"})).ok,"restore original fixture state");result.textContent="PASS";return;
  }
  if(scenario.startsWith("refresh-")){
    const artifact=scenario.startsWith("refresh-artifact"),revoked=scenario.endsWith("-revoke"),old=fixture.revisionBodies[revoked?0:1];
    const area=()=>artifact?document.querySelector(".bot-artifacts"):panel(),open=()=>artifact?area()?.querySelector(".artifact-opened"):area()?.querySelector("article.opened");
    if(artifact){
     const row=await wait(()=>area()?.querySelector("li[data-artifact-key]"),"actual artifact feed");row.querySelector(".artifact-opening").click();
    }else{
     await wait(()=>entry(fixture.revisionMatter),"actual report matter");await choose(fixture.revisionMatter);
     const row=await wait(()=>[...panel().querySelectorAll(".feed li[data-kind]")].find(x=>x.dataset.kind==="report"),"actual report row");row.querySelector(".milestone-link").click();
    }
    await wait(()=>button(open(),"上一版")&&!button(open(),"上一版").disabled&&open().innerText.includes(fixture.revisionBodies[2]),"current published report opened");
    button(open(),"上一版").click();await wait(()=>open()?.innerText.includes(old)&&button(open(),"批注"),"old originally saved exact report");
    const selectedVersion=()=>revoked?old:[...open()?.querySelectorAll("a")||[]].find(a=>a.innerText==="第二版原始附件.txt")?.href;
    const original=selectedVersion();check(revoked||original?.includes(fixture.revisionIds[1]),"exact original attachment fixture");
    const feedName=artifact?"/artifact-feed":"/matter-feed";
    const headReads=()=>requests.filter(r=>r.path.endsWith(feedName)&&!r.query.includes("exact=")).length;
    const count=headReads(),trigger=async status=>{const res=await nativeFetch("/__matter_transition/resource-wait-"+status,{method:"POST"});check(res.ok,"actual resource-wait status change");};
    holdRefreshHead=true;await trigger("queued");await wait(()=>held,"real same-scope refresh in flight");
    check(open()?.innerText.includes(old)&&selectedVersion()===original&&button(open(),"批注"),"old selected exact report and attachment disappeared during a resource-wait refresh");
    if(revoked){
      check((await nativeFetch("/__matter_transition/stable-refresh-revoke",{method:"POST"})).ok,"actual share revocation");
      await wait(()=>!document.body.innerText.includes(old)&&!open(),"actual permission loss clears opened original");
      const delayed=heldRefreshReceipt;release();await wait(()=>delayed.status===200,"old authorized HTTP response physically returned");await nextTick();await nextTick();
      check(!document.body.innerText.includes(old)&&!open(),"late previously authorized response revived revoked original");
      check((await nativeFetch("/__matter_transition/stable-refresh-restore",{method:"POST"})).ok,"restore synthetic share for independent next browser");
      await trigger("done");result.textContent="PASS";return;
    }
    const botReads=()=>requests.filter(r=>r.path==="/api/employees/"+fixture.revisionBot).length;
    for(const status of ["running","waiting"]){const n=botReads();await trigger(status);await wait(()=>botReads()>n,"actual SSE task summary refresh");check(open()?.innerText.includes(old)&&selectedVersion()===original,"repeated wait state cleared existing report or its original attachment");}
    check(headReads()===count+1,"same-scope background requests must coalesce while one is held");
    release();await wait(()=>headReads()>=count+2&&requests.filter(r=>r.path.endsWith(feedName)&&!r.query.includes("exact=")).at(-1)?.status===200,"coalesced actual refresh completed");
    await wait(()=>open()?.innerText.includes(old)&&selectedVersion()===original&&button(open(),"批注"),"exact old report must remain available after latest refresh");
    check(headReads()<=count+3,"unnecessary repeated head refreshes");
    held=false;holdRefreshHead=true;await trigger("running");await wait(()=>held,"another real same-scope refresh held before explicit close");
    if(artifact)area().querySelector('[aria-label="返回产物列表"]').click();else button(panel().querySelector(".detail-header"),"返回时间线").click();
    await wait(()=>!open(),"explicit close");const late=heldRefreshReceipt;release();await wait(()=>late.status===200,"old same-scope refresh returned after explicit close");await nextTick();await nextTick();
    await trigger("done");check(!open(),"late refresh reopened a report the user explicitly closed");result.textContent="PASS";return;
  }
  if(scenario==="rsi-record-fallback"){
    const original=await wait(()=>document.querySelector('.chat-bubble-link.chat-task-link[data-task-id="'+fixture.rsiScan+'"]'),"actual owner-visible dedicated scan reference");
    original.click();
    await wait(()=>location.pathname.endsWith("/tasks/"+fixture.rsiScan)&&document.querySelector(".task-detail[data-task-id='"+fixture.rsiScan+"']"),"dedicated record without its own matter opens exact secondary original");
    check(!document.querySelector(".work-panel"),"secondary original must not reintroduce work panel");
    document.querySelector('.task-detail [aria-label="返回上一页"]').click();
    await wait(()=>document.querySelector(".chat-composer")&&navTab("对话")?.getAttribute("aria-current")==="page","return to actual original chat");
    result.textContent="PASS";return;
  }
  if(scenario==="desktop-side-badge-switch"){
   const draft="A对话未发送草稿，只属于A";
   const old=await wait(()=>document.querySelector(".chat-composer textarea"),"A real private chat");old.value=draft;old.dispatchEvent(new Event("input",{bubbles:true}));
   navTab("事项").click();await wait(()=>document.querySelector(".desktop-workspace-split")&&entry(fixture.matterId)&&document.querySelector(".chat-composer textarea")===old,"A side matter and original chat");
   const badge=name=>[...document.querySelectorAll(".employee-item")].find(e=>e.getClientRects().length&&e.innerText.includes(name))?.querySelector(".count-action");
   check(!badge("活跃置顶实测"),"generic wait must not become a sidebar attention badge");
   check((await nativeFetch("/__matter_transition/badge-switch-request",{method:"POST"})).ok,"real B input request");
   (await wait(()=>badge("活跃置顶实测"),"B actual sidebar attention badge")).click();
   await wait(()=>document.querySelector(".employee-header")?.innerText.includes("活跃置顶实测")&&entry(fixture.orderMatter),"B actual authorized matter directory after sidebar badge");
   const b=await wait(()=>document.querySelector(".chat-composer textarea")?.getClientRects().length&&document.querySelector(".chat-composer textarea"),"B actual conversation remains visible while switching matter to matter");
   check(b!==old&&!b.value.includes(draft)&&document.querySelector(".desktop-workspace-split"),"B must not inherit A draft or lose side panel");
   check((await nativeFetch("/__matter_transition/badge-switch-resolve",{method:"POST"})).ok,"B request withdrawn");
   await wait(()=>!badge("活跃置顶实测"),"withdrawn B prompt no longer a reminder while generic waiting remains");
   (await wait(()=>badge("事项测试 Bot"),"A actual own attention badge")).click();
   await wait(()=>document.querySelector(".employee-header")?.innerText.includes("事项测试 Bot")&&entry(fixture.matterId)&&document.querySelector(".chat-composer textarea")?.value===draft,"A actual chat draft restored through matter badge");
   check(document.querySelector(".desktop-workspace-split"),"returning A lost concurrent split");result.textContent="PASS";return;
  }
  if(scenario==="chat-side-matter-link"){
   const composer=await wait(()=>document.querySelector(".chat-composer textarea"),"actual original chat composer");
   const original=document.querySelector(".employee-chat-layout"),scroller=original.querySelector(".chat-scroll");
   const child=()=>original.querySelector('.chat-bubble-link.chat-task-link[data-task-id="'+fixture.dotChild+'"]');
   await wait(child,"actual original multi-execution child receipt");
   const draft="旧聊天草稿保留，引用真实子执行";composer.value=draft;composer.dispatchEvent(new Event("input",{bubbles:true}));
   const waitPanel=async tab=>{navTab(tab).click();await wait(()=>original.getClientRects().length&&navTab(tab)?.getAttribute("aria-current")==="page"&&document.querySelector(".desktop-workspace-split"),"actual open "+tab+" beside the same conversation");};
   const assertOriginal=()=>check(document.querySelector(".employee-chat-layout")===original&&original.getClientRects().length&&original.querySelector(".chat-composer textarea")===composer&&composer.value===draft,"canonical right-side navigation changed original chat or draft");
   for(const tab of ["事项","产物","意图"]){
    await waitPanel(tab);
    if(tab==="事项"){await wait(()=>entry(fixture.matterId),"different authorized matter in side panel");await choose(fixture.matterId);await wait(()=>selectedEntry()?.dataset.matterId===fixture.matterId,"actual initial different matter");}
    const source=await wait(child,"original true child source remains visible alongside "+tab);
    source.scrollIntoView({block:"center"});await nextTick();const before=scroller.scrollTop;
    source.click();await wait(()=>location.pathname.endsWith("/intent/"+fixture.dotRoot)&&selectedEntry()?.dataset.matterId===fixture.dotMatter&&contents().includes("模型目录"),"left visible chat child must route canonical right-side matter from "+tab);
    assertOriginal();check(Math.abs(scroller.scrollTop-before)<24,"source navigation unexpectedly reset original chat position");
   }
   // An authentic already-read HTTP response must never reopen a pane after
   // the user selects another tab, closes the side panel, or hides the chat.
   const hold=async()=>{holdChatSource=true;chatSourceHeld=false;chatSourceArrived=false;(await wait(child,"same original source")).click();await wait(()=>chatSourceHeld,"real authorized directory response held");};
   const releaseOld=async()=>{chatSourceRelease();await wait(()=>chatSourceArrived,"old authorized response physically returned");await nextTick();await nextTick();};
   await waitPanel("产物");await hold();navTab("意图").click();await wait(()=>navTab("意图")?.getAttribute("aria-current")==="page","newer user tab");await releaseOld();
   check(navTab("意图")?.getAttribute("aria-current")==="page","old left source hijacked newer side tab");
   await hold();document.querySelector('[aria-label="关闭右侧工作区"]').click();await wait(()=>navTab("对话")?.getAttribute("aria-current")==="page","user explicitly closed side panel");await releaseOld();
   check(navTab("对话")?.getAttribute("aria-current")==="page","old source reopened explicitly closed workspace");assertOriginal();
   await waitPanel("产物");await hold();const shell=document.querySelector(".employee-conversation-surface"),oldStyle=shell.style.maxWidth;shell.style.maxWidth="800px";
   await wait(()=>!original.getClientRects().length,"actual width change hides chat on narrow workspace");await releaseOld();check(navTab("产物")?.getAttribute("aria-current")==="page","old source reopened hidden narrow chat");shell.style.maxWidth=oldStyle;await wait(()=>original.getClientRects().length,"chat visible again at restored width");
   await hold();const other=await wait(()=>[...document.querySelectorAll(".employee-item")].find(e=>e.getClientRects().length&&e.innerText.includes("事项布局测试")),"other authorized Bot visible");other.click();await wait(()=>document.querySelector(".employee-header")?.innerText.includes("事项布局测试"),"actual scoped Bot switch");await releaseOld();
   check(document.querySelector(".employee-header")?.innerText.includes("事项布局测试")&&!location.pathname.endsWith(fixture.dotRoot),"late source crossed Bot selection");
   const again=await wait(()=>[...document.querySelectorAll(".employee-item")].find(e=>e.getClientRects().length&&e.innerText.includes("事项测试 Bot")),"original Bot entry");again.click();await wait(()=>document.querySelector(".chat-composer textarea")?.value===draft,"original chat draft restores after Bot switch");
   check(!requests.some(r=>r.method==="POST"&&r.path.endsWith("/messages")),"source navigation sent a user message");result.textContent="PASS";return;
  }
  if(scenario==="chat-matter-link"){
    await wait(()=>document.querySelector(".chat-composer"),"real chat started");
    // This actual source is the child in a different matter than the one
    // currently remembered in the directory.
    navTab("事项").click();await wait(()=>entry(fixture.matterId),"other actual matter directory");
    await choose(fixture.matterId);await wait(()=>contents().includes("官网套餐清单"),"different matter initially selected");
    navTab("对话").click();const child=await wait(()=>document.querySelector('.chat-bubble-link.chat-task-link[data-task-id="'+fixture.dotChild+'"]'),"actual attached child task footer");
    child.click();await wait(()=>location.pathname.endsWith("/intent/"+fixture.dotRoot)&&selectedEntry()?.dataset.matterId===fixture.dotMatter&&contents().includes("模型目录"),"child footer must open canonical root matter and its actual timeline");
    check(!location.pathname.endsWith("/intent/"+fixture.dotChild),"a child ID must not become the canonical deep link");
    check(entries().filter(e=>e.dataset.matterId===fixture.dotMatter).length===1,"multiple tasks duplicated matter");
    const cross=await nativeFetch("/api/employees/"+encodeURIComponent(fixture.botId)+"/matters?view=directory&from="+encodeURIComponent(fixture.responsiveA));
    check(cross.ok&&(await cross.json()).focused===null,"cross-Bot task reference must not resolve a matter");
    const back=panel().querySelector('[aria-label="返回事项列表"]');
    if(back?.getClientRects().length){back.click();await wait(()=>location.pathname.endsWith("/intent")&&directoryVisible(),"root detail returns to its own directory");}
    navTab("对话").click();await wait(()=>document.querySelector(".chat-composer")&&location.pathname.includes("/employees/"+encodeURIComponent(fixture.botId)),"back to actual original chat");
    const again=await wait(()=>document.querySelector('.chat-bubble-link.chat-task-link[data-task-id="'+fixture.dotChild+'"]'),"same chat receipt after return");
    holdChatSource=true;again.click();await wait(()=>chatSourceHeld,"actual authorized HTTP response in flight");
    navTab("产物").click();await wait(()=>navTab("产物")?.getAttribute("aria-current")==="page","different tab selected before old resolution");
    chatSourceRelease();await wait(()=>chatSourceArrived,"old response physically returned");
    await nextTick();await nextTick();
    check(navTab("产物")?.getAttribute("aria-current")==="page"&&!location.pathname.includes("/intent/"),"late source resolution must not hijack the user's newer tab");
    result.textContent="PASS";return;
  }
  if(scenario==="unified-shell-readonly"){
    await wait(()=>entry(fixture.revisionMatter)?.querySelector(".item-tag")?.innerText==="#报告归档","actual shared readonly item tag");
    check(!document.querySelector(".employee-header .current-task-tag")&&!document.querySelector(".employee-header").innerText.includes("#校验历史"),"global current tag must not be used as item tag");
    await choose(fixture.revisionMatter);await wait(()=>panel().querySelector(".matter-heading .item-tag")?.innerText==="#报告归档","same actual matter detail tag");
    navTab("产物").click();await wait(()=>document.querySelector(".bot-artifacts .artifact-meta .item-tag")?.innerText==="#报告归档","actual shared report tag");
    check(!navTab("对话")&&!document.querySelector(".work-toggle")&&!document.querySelector(".work-panel"),"read-only must not gain chat or panel controls");
    result.textContent="PASS";return;
  }
  if(scenario==="revision-reference"){
    const getLinks=()=>[...document.querySelectorAll(".chat-version-link")];
    await wait(()=>getLinks().length,"actual published original report receipt");
    const published=await wait(()=>getLinks().find(el=>el.innerText.includes("第 3 版")),"actual published receipt with exact immutable version");published.click();
    const original=await wait(()=>document.querySelector(".tasks-layout.single-record .task-detail[data-task-id='"+fixture.revisionTask+"']"),"secondary original record, not duplicate panel");
    await wait(()=>original.querySelector(".draft-body")?.innerText.includes(fixture.revisionBodies[2]),"exact published third version, not newer saved V4");
    check(!original.querySelector(".draft-body")?.innerText.includes(fixture.revisionBodies[3]),"unpublished current version substituted for exact receipt");
    const first=await wait(()=>[...original.querySelectorAll(".delivery-versions .version-entry")].find(row=>row.querySelector(".version-number")?.textContent==="V1"),"retained first immutable version");
    button(first,"查看正文").click();await wait(()=>original.querySelector(".draft-body")?.innerText.includes(fixture.revisionBodies[0]),"retained exact earlier original report");
    check(!document.querySelector(".work-panel"),"duplicate panel restored for exact receipt");
    check(location.pathname.endsWith("/tasks/"+fixture.revisionTask),"actual secondary record address");
    original.querySelector('[aria-label="返回上一页"]').click();await wait(()=>[ "/employees/"+encodeURIComponent(fixture.revisionBot),"/employees/"+encodeURIComponent(fixture.revisionBot)+"/chat" ].includes(location.pathname)&&navTab("对话")?.getAttribute("aria-current")==="page"&&document.querySelector(".chat-composer"),"direct original Back must restore actual prior chat");
    result.textContent="PASS";return;
  }
  if(scenario==="unified-shell"){
    await wait(()=>document.querySelector(".chat-composer"),"actual chat opened");
    check(!document.querySelector(".work-panel")&&!document.querySelector(".work-toggle"),"duplicate work panel still mounted");
    const composer=document.querySelector(".chat-composer textarea");
    composer.value="/tag 研究组";composer.dispatchEvent(new Event("input",{bubbles:true}));
    await wait(()=>document.querySelector(".chat-composer .send:not(:disabled)"),"actual tag command ready");
    document.querySelector(".chat-composer .send").click();
    await wait(()=>requests.some(r=>r.path.endsWith("/messages")&&r.method==="POST"&&r.status===200),"host tag command confirmed");
    await wait(()=>document.querySelector(".bot-context strong")?.innerText.includes("研究组"),"actual active tag remains in chat context");
    navTab("事项").click();await wait(()=>entry(fixture.responsiveMatterA)&&entry(fixture.responsiveMatterB),"actual directory");
    const itemTag=id=>entry(id)?.querySelector(".item-tag")?.innerText;
    check(itemTag(fixture.responsiveMatterA)==="#调研组"&&itemTag(fixture.responsiveMatterB)==="#修订组","each actual matter must carry its own stored tag");
    check(entries().some(el=>el.innerText.includes("其他独立事项")&&!el.querySelector(".item-tag")),"untagged matter falsely borrowed current tag");
    check(!document.querySelector(".employee-header").innerText.includes("#研究组"),"current global tag falsely used as page title");
    await choose(fixture.responsiveMatterB);await wait(()=>panel().querySelector(".matter-heading .item-tag")?.innerText==="#修订组","actual selected matter detail tag");
    navTab("产物").click();
    const rowTag=id=>[...document.querySelectorAll(".bot-artifacts [data-source-task]")].find(row=>row.dataset.sourceTask===id)?.querySelector(".item-tag")?.innerText;
    await wait(()=>rowTag(fixture.responsiveA)&&rowTag(fixture.responsiveB),"actual authorization-filtered published artifact tags");
    check(rowTag(fixture.responsiveA)==="#调研组"&&rowTag(fixture.responsiveB)==="#修订组","artifact tag must be source task's actual tag");
    navTab("事项").click();await wait(()=>entries().length,"return directory");
    if(!directoryVisible()){panel().querySelector('[aria-label="返回事项列表"]').click();await wait(directoryVisible,"directory restored");}
    const search=panel().querySelector('[aria-label="搜索原记录"]');check(search,"existing historical search not reachable through matters");search.click();
    await wait(()=>document.querySelector(".search-field"),"existing original record search");document.querySelector('[aria-label="关闭搜索面板"]').click();
    navTab("对话").click();await wait(()=>document.querySelector(".chat-composer textarea"),"back to chat");
    const clear=document.querySelector(".chat-composer textarea");clear.value="/tag clear";clear.dispatchEvent(new Event("input",{bubbles:true}));await wait(()=>document.querySelector(".chat-composer .send:not(:disabled)"),"clear command ready");
    document.querySelector(".chat-composer .send").click();await wait(()=>!document.querySelector(".bot-context strong"),"actual current chat tag clears");
    check(!document.querySelector(".work-panel")&&!document.querySelector(".work-toggle"),"return recreates duplicate panel");
    navTab("事项").click();await wait(()=>directoryVisible()&&itemTag(fixture.responsiveMatterA)==="#调研组","clearing current tag does not erase item tag");result.textContent="PASS";return;
  }
  if(scenario.startsWith("matter-revisions")){
    await wait(()=>entries().some(e=>e.dataset.matterId===fixture.revisionMatter),"actual registered matter");
    await choose(fixture.revisionMatter);
    const reports=()=>[...(panel()?.querySelectorAll(".feed li[data-kind]")||[])].filter(e=>["report","archive_report"].includes(e.dataset.kind));
    const [v1,v2,v3,v4]=fixture.revisionBodies,ids=fixture.revisionIds,readonly=scenario.endsWith("readonly");
    await wait(()=>reports().length&&reports()[0].innerText.includes(v3),"published third revision must be the visible matter result");
    check(reports().length===1&&!contents().includes(v1)&&!contents().includes(v2)&&!contents().includes(v4),"one publication-led slot per exact family");
    const activityRow=id=>panel()?.querySelector('[data-activity-task="'+id+'"]');
    await wait(()=>activityRow(fixture.revisionTask)?.innerText.includes(v3),"compact status uses the actual released third report");
    check(!activityRow(fixture.revisionTask).innerText.includes(v4),"unpublished summary in activity");
    check(!requests.some(r=>r.path.includes("/delivery-versions/")&&r.path.includes("/tasks/"+fixture.revisionTask+"/")),"compact results prefetch exact private report bodies");
    const activityReply=await nativeFetch("/api/employees/"+fixture.revisionBot+"/matters?view=records&lane=activity&anchor="+fixture.revisionTask);
    check(activityReply.ok,"actual authorized activity endpoint");
    const activityData=await activityReply.json(),source=activityData.records.find(r=>r.task===fixture.revisionTask);
    check(source&&source.status==="done"&&!source.note&&!source.noteKind&&fixture.revisionBodies.every(body=>!JSON.stringify(activityData).includes(body)),"terminal activity API carried mutable unpublished report content");
    const counts=()=>[requests.filter(r=>r.path.endsWith("/matter-feed")&&r.query.includes("exact=")).length,requests.filter(r=>r.path.includes("/delivery-versions/")&&!r.path.endsWith("/proof")).length];
    const open=()=>panel().querySelector("article.opened"),prev=()=>button(open(),"上一版"),next=()=>button(open(),"下一版");
    const shown=async(i,before)=>{await wait(()=>open()?.innerText.includes(fixture.revisionBodies[i]),"actual exact version "+(i+1));check(fixture.revisionBodies.every((text,j)=>i===j||!open().innerText.includes(text)),"versions mixed in report detail");
      check(counts().every((c,k)=>c===before[k]+1),"each clicked revision reads just one exact event and one exact immutable version; before="+JSON.stringify(before)+" after="+JSON.stringify(counts())+" receipts="+JSON.stringify(requests.slice(-12)));
      const last=requests.filter(r=>r.path.includes("/delivery-versions/")&&!r.path.endsWith("/proof")).at(-1);check(last.path.endsWith("/"+ids[i]),"wrong selected version route");geometry();};
    let before=counts();reports()[0].querySelector(".milestone-link").click();await shown(2,before);
    check(button(open(),"HTML 预览")&&button(open(),"导出")&&button(open(),readonly?"查看批注":"批注"),"direct exact publication preview, export and annotation actions are missing");
    const currentNote="原版批注 第三版 "+innerWidth,oldNote="原版批注 第二版 "+innerWidth;
    if(!readonly){
      if(innerWidth===390)await verifyPreviewExport(open(),v3,[v1,v2,v4]);
      await saveSelectedNote(open(),currentNote);await verifyNotes(open(),currentNote,false,"第二版");
    }else await verifyNotes(open(),"原版批注 第三版 390",true,"第二版");
    before=counts();prev().click();await shown(readonly?0:1,before);
    if(!readonly){
      const link=[...open().querySelectorAll("a")].find(a=>a.innerText==="第二版原始附件.txt");
      check(link&&link.href.includes(ids[1])&&!link.href.includes(ids[2]),"archival attachment misattributed");
      const r=await nativeFetch(link.href);check(r.ok&&(await r.text())==="第二版原始字节","original exact attachment bytes");
      const imageFile=[...open().querySelectorAll(".original-file")].find(el=>el.innerText.includes("第二版原图.png"));
      check(imageFile&&button(imageFile,"预览图片"),"direct exact original image preview missing");button(imageFile,"预览图片").click();
      const image=await wait(()=>imageFile.querySelector("dialog[open] img")?.naturalWidth===1&&imageFile.querySelector("dialog[open] img"),"real original archive raster decoded");
      check(image.src.startsWith("blob:"),"original attachment must decode safely");button(imageFile.querySelector("dialog"),"关闭预览").click();
      await verifyPreviewExport(open(),v2,[v1,v3,v4]);
      // The original downloaded PNG is octet-stream; the annotation
      // editor must still decode the same frozen pixels without changing its key.
      button(open(),"批注").click();
      const pictureModal=await wait(notesModal,"original image annotation dialog");
      const pictureAsset=[...pictureModal.querySelectorAll(".asset")].find(e=>e.innerText.includes("第二版原图.png"));
      check(pictureAsset&&button(pictureAsset,"框选批注"),"original raster annotation selector missing");
      button(pictureAsset,"框选批注").click();
      await wait(()=>pictureModal.querySelector(".image-editor img")?.naturalWidth===1,"exact frozen original raster loads for region annotation");
      await closeNotes();
      await saveSelectedNote(open(),oldNote,"第二版原始附件.txt");await verifyNotes(open(),oldNote,false,"第三版");
      before=counts();prev().click();await shown(0,before);
      before=counts();next().click();await shown(1,before);
    }
    before=counts();next().click();await shown(2,before);
    if(!readonly)await verifyNotes(open(),currentNote,false,"第二版");
    else await verifyNotes(open(),"原版批注 第三版 390",true,"第二版");
    if(!readonly){
      before=counts();next().click();await shown(3,before);check(next().disabled,"no next beyond exact authorized family");await verifyNotes(open(),null);
      before=counts();prev().click();await shown(2,before);
    }else check(next().disabled&&!open().innerText.includes(v4),"owner archive leaked through shared version controls");
    check(!requests.some(r=>r.path.endsWith("/artifact-feed")),"matter should not ask user to switch or fetch separate artifact feed");
    button(panel().querySelector(".detail-header"),"返回时间线").click();await wait(()=>reports().length===1,"single family remains folded after navigation");check(reports()[0].innerText.includes(v3),"saved draft-like version replaced latest publication");
    if(!readonly){
      before=counts();reports()[0].querySelector(".milestone-link").click();await shown(2,before);before=counts();prev().click();await shown(1,before);
      navTab("产物").click();
      const card=await wait(()=>[...document.querySelectorAll(".bot-artifacts li")].find(el=>el.querySelector(".artifact-opening")?.title.includes(v3)),"same publication-led Bot artifact");
      const visiblePublicationText=[...document.querySelectorAll(".bot-artifacts .artifact-opening")].map(el=>el.title+" "+el.getAttribute("aria-description")).join("\n")+"\n"+document.querySelector(".bot-artifacts").innerText;
      check(!visiblePublicationText.includes(v2)&&!visiblePublicationText.includes(v4),"saved version became another published artifact, including accessible previews");
      await openArtifactRow(card);
      const detail=()=>artifactOpenedFor(card);
      await wait(()=>detail()?.innerText.includes(v3),"same V3 current artifact");await verifyNotes(detail(),currentNote,false,"第二版");
      detail()?.querySelector('[aria-label="上一版"]').click();await wait(()=>detail()?.innerText.includes(v2),"same exact V2 historical artifact");
      await verifyNotes(detail(),oldNote,false,"第三版");
      if(innerWidth===390)await verifyPreviewExport(detail(),v2,[v1,v3,v4]);
      detail()?.querySelector('[aria-label="下一版"]').click();await wait(()=>detail()?.innerText.includes(v3),"same V3");
      detail()?.querySelector('[aria-label="下一版"]').click();await wait(()=>detail()?.innerText.includes(v4),"same V4 unpublished saved original");await verifyNotes(detail(),null);
      detail()?.querySelector('[aria-label="上一版"]').click();await wait(()=>detail()?.innerText.includes(v3),"same V3 after V4");
      navTab("事项").click();await wait(()=>entries().length,"return same matter");
      await choose(fixture.revisionMatter);await wait(()=>reports().length===1,"same main result after tab return");
      reports()[0].querySelector(".milestone-link").click();await wait(()=>open()?.innerText.includes(v3),"reopen exact current report after artifact");
      prev().click();await wait(()=>open()?.innerText.includes(v2),"actual previous report toolbar for final screenshot");
    }
    // Run newly added state-changing activity checks only after the
    // original exact one-read-per-click/version and annotation assertions.
    // Otherwise these real SSE updates can legitimately coincide with a
    // visibility recheck during that existing fast-path test.
    if(open()){button(panel().querySelector(".detail-header"),"返回时间线").click();await wait(()=>reports().length===1,"return to published result after exact version checks");}
    await choose(fixture.unpublishedMatter);
    await wait(()=>activityRow(fixture.unpublishedTask),"completed lifecycle without a publication");
    check(!activityRow(fixture.unpublishedTask).querySelector(".chain-item-note")&&!contents().includes(fixture.unpublishedText),"unpublished-only completion invented result");
    await choose(fixture.revisionMatter);
    await wait(()=>reports().length===1&&activityRow(fixture.revisionTask)?.innerText.includes(v3),"published revision remains the only current result");
    // Reuse the same exact released-report / unreleased-saved-version
    // fixture, now while its original execution is genuinely running.
    check((await nativeFetch("/__matter_transition/revision-publication-live",{method:"POST"})).ok,"actual live execution transition");
    await wait(()=>activityRow(fixture.revisionTask)?.dataset.status==="running","latest execution status must remain live");
    if(!readonly)await wait(()=>activityRow(fixture.revisionTask)?.innerText.includes(fixture.revisionLiveNote),"actual latest live progress");
    const liveRow=activityRow(fixture.revisionTask);
    check(reports().length===1&&reports()[0].innerText.includes(v3)&&!contents().includes(v4),"newer saved draft displaced the only published result during live execution");
    check(!liveRow.innerText.includes("结果：")&&!liveRow.innerText.includes(v3)&&!liveRow.innerText.includes(v4),"running activity confused progress with a conclusion");
    const rowButton=liveRow.querySelector("button");
    if(readonly)check(rowButton.disabled&&!liveRow.innerText.includes(fixture.revisionLiveNote),"shared reader acquired private live progress or execution access");
    else{
     const start=requests.length;
     recordClick={at:performance.now(),index:start,fired:false,connected:!!rowButton?.isConnected,disabled:!!rowButton?.disabled,visible:!!rowButton?.getClientRects().length};
     check(recordClick.connected&&!recordClick.disabled&&recordClick.visible,"actual live execution row remains actionable");
     rowButton.addEventListener("click",()=>{recordClick.fired=true;},{capture:true,once:true});rowButton.click();
     await wait(()=>contents().includes(fixture.revisionLiveLog)&&contents().includes("只读执行记录"),"single click opens the exact live execution transcript");
     check(requests.slice(start).some(r=>r.method==="GET"&&r.path.endsWith("/sessions/"+fixture.revisionSession))&&!requests.slice(start).some(r=>r.path.includes("/debug/")),"exact live source or authorization lost");
     history.back();await wait(()=>activityRow(fixture.revisionTask)?.getClientRects().length,"back to same active matter");
    }
    check((await nativeFetch("/__matter_transition/revision-publication-restore",{method:"POST"})).ok,"restore exact version fixture state");
    await wait(()=>activityRow(fixture.revisionTask)?.dataset.status==="done"&&activityRow(fixture.revisionTask)?.innerText.includes(v3),"published result restored after actual execution transition");
    result.textContent="PASS";return;
  }
  if(isIntent){
    const view=()=>document.querySelector(".bot-intentions"),items=()=>[...(view()?.querySelectorAll("li[data-intent-slot]")||[])],row=id=>items().find(x=>x.dataset.sourceTask===id);
    if(scenario.startsWith("intention-annot")){
      const target=fixture.noteTasks[scenario.endsWith("-stale")?777:innerWidth],r=()=>row(target),posts=()=>requests.filter(q=>q.path.endsWith("/active-intents/correct")&&q.method==="POST").length;
      await wait(r,"real native source");r().querySelector(".artifact-opening").click();
      const toolbar=await wait(()=>r()?.querySelector(".intent-note-tools button"),"exact intent offers annotations");
      const body=key=>r()?.querySelector('[data-note-body="'+key+'"]');
      // The usual read view supports direct selection too; preview exercises
      // entering annotation mode first (mobile tap fallback).
      const direct=scenario==="intention-annotations";
      if(!direct)toolbar.click();
      const a=await wait(()=>direct?r()?.querySelector('.intent-section.primary .markdown-body'):body("acceptance"),"field-level Markdown body");
      const strong=a.querySelector("strong"),next=strong.nextSibling,range=document.createRange();range.setStart(strong.firstChild,0);range.setEnd(next,2);
      const sel=getSelection();sel.removeAllRanges();sel.addRange(range);document.dispatchEvent(new Event("selectionchange"));
      (await wait(()=>[...r().querySelectorAll(direct?".intent-note-tools button":".note-field-add")].find(x=>x.innerText==="批注所选文字"),"actual Range selection")).click();
      async function store(comment){
       const box=await wait(()=>r().querySelector(".intent-note-input"),"anchored note editor");
       box.value=comment;box.dispatchEvent(new Event("input",{bubbles:true}));
       (await wait(()=>r().querySelector('.note-compose button[type=submit]:not(:disabled)'),"save local draft")).click();
       await wait(()=>!r().querySelector(".note-compose"),"draft stored without sending");
      }
      await store("暂按人民币");const first=r().querySelector(".saved-intent-note");
      check(first.querySelector("blockquote").textContent==="原币金额","exact repeated excerpt");
      first.querySelector("button").click();await store("这一处换算为港币");
      // The mobile fallback can target a full paragraph without tiny drag handles.
      body("counterexample").querySelector("p").click();await store("丢弃这条");
      const dropped=[...r().querySelectorAll(".saved-intent-note")].find(x=>x.textContent.includes("丢弃这条"));dropped.querySelectorAll("button")[1].click();
      await wait(()=>!r().innerText.includes("丢弃这条"),"removed note no longer visible");
      const constraint=body("constraints").querySelector("p");
      if(innerWidth===390){
        constraint.scrollIntoView({block:"center"});const b=constraint.getBoundingClientRect();
        result.textContent="tap-fixture:"+Math.round(b.left+12)+","+Math.round(b.top+b.height/2);
        await wait(()=>r().querySelector(".intent-note-input"),"native Chromium touch tap anchors a paragraph");result.textContent="pending";
      }else constraint.click();
      await store("也接受供应商的盖章确认函");
      await wait(()=>r().querySelector(".note-submit")?.textContent.includes("2"),"two unsent notes");
      const prior=requests.filter(q=>q.path.endsWith("/active-intents")&&q.query.includes("exact=")).length;
      check((await nativeFetch("/__matter_transition/intent-correction-refresh",{method:"POST"})).ok,"refresh sources");
      await wait(()=>requests.filter(q=>q.path.endsWith("/active-intents")&&q.query.includes("exact=")).length>prior&&r()?.querySelector(".note-submit")?.textContent.includes("2"),"same exact scoped drafts restored");
      if(globalThis.CSS?.highlights)await wait(()=>CSS.highlights.get("vega-intent-notes")?.size===2,"both original excerpts highlighted");
      const save=r().querySelector(".note-submit");check(save.getBoundingClientRect().right<=innerWidth+1,"submit overflows");
      check(posts()===0,"editing, removing, and saving individual notes must not instruct the task");
      if(scenario.endsWith("-stale")){
       check((await nativeFetch("/__matter_transition/intent-annotation-replace",{method:"POST"})).ok,"new native intent commitment");
       await wait(()=>r()?.querySelector(".artifact-opening")?.textContent.includes("已更新的供应商报价意图")&&!r()?.querySelector(".note-submit"),"old unsent notes discarded on revision change");
       const exactKey=r().dataset.artifactKey,at=requests.length;
       const rowButton=r().querySelector(".artifact-opening");check(rowButton.getAttribute("aria-expanded")==="false","different version must not reopen old draft");
       holdNext=true;rowButton.click();await wait(()=>held,"hold genuine chosen current-version response during secondary state update");
       check((await nativeFetch("/__matter_transition/intent-correction-refresh",{method:"POST"})).ok,"second compact state event while exact GET is in flight");
       const priorVersion=await wait(()=>requests.slice(at).filter(q=>q.path.endsWith("/active-intents")&&new URLSearchParams(q.query).get("exact")===exactKey).length>=2&&
         r()?.querySelector('[aria-label="上一版"]:not(:disabled)'),"one click survives invalidation via a fresh authorized exact lookup");
       check(!r().querySelector(".note-submit")&&posts()===0,"retained read locator may not restore stale drafts");release();
       await wait(()=>heldExactReceipt.status===200,"discard interrupted first exact response after the fresh read");
       priorVersion.click();
       await wait(()=>r()?.querySelector(".revision-buttons .caption")?.textContent==="历史","exact previous revision opens");
       check(!r().querySelector(".intent-note-tools")&&!r().querySelector(".intent-correct-form")&&posts()===0,"history cannot send an annotation or restore a draft");
       result.textContent="PASS";return;
      }
      if(scenario.endsWith("preview")){r().querySelector(".intent-note-toolbar").scrollIntoView({block:"start"});result.textContent="PASS";return;}
      save.click();await wait(()=>view()?.innerText.includes("批注已发送")&&!r(),"authenticated batch accepted; old current card removed");
      check(posts()===1,"one mutation for the two surviving notes");result.textContent="PASS";return;
    }
    if(scenario==="intention-correction"){
      const target=fixture.correctionTasks[innerWidth];
      await wait(()=>row(target),"actual native current intent card");
      row(target).querySelector(".artifact-opening").click();
      await wait(()=>row(target)?.querySelector(".intent-correct-button"),"current actor can correct exact detail");
      row(target).querySelector(".intent-correct-button").click();
      const input=await wait(()=>row(target)?.querySelector('[aria-label="纠正当前意图"]'),"native correction form");
      input.value="这里按港币而非人民币 "+innerWidth;input.dispatchEvent(new Event("input",{bubbles:true}));
      const priorReads=requests.filter(r=>r.path.endsWith("/active-intents")&&r.query.includes("exact=")).length;
      const refreshed=await nativeFetch("/__matter_transition/intent-correction-refresh",{method:"POST"});check(refreshed.ok,"unrelated refresh fixture failed");
      await wait(()=>requests.filter(r=>r.path.endsWith("/active-intents")&&r.query.includes("exact=")).length>priorReads&&
         row(target)?.querySelector('[aria-label="纠正当前意图"]')?.value==="这里按港币而非人民币 "+innerWidth,"same exact draft recovered after authorized refresh");
      const submit=await wait(()=>row(target)?.querySelector(".intent-correct-send:not(:disabled)"),"valid correction text");
      check(input.getBoundingClientRect().right<=innerWidth+1,"correction form overflows");
      submit.click();
      await wait(()=>view()?.innerText.includes("更正已发送，正在按新要求更新理解"),"authenticated correction accepted");
      await wait(()=>!row(target),"superseded version no longer current");
      check(requests.some(r=>r.path.endsWith("/active-intents/correct")&&r.method==="POST"),"real correction POST omitted");
      result.textContent="PASS";return;
    }

    const a=()=>row(fixture.intentA),b=()=>row(fixture.intentB);
    await wait(()=>b()&&(scenario==="intention-revoke"||a()),"real live intentions in one matter");
    check(navTab("意图")?.getAttribute("aria-current")==="page","intention is not a top-level tab");
    check(items().length===2||scenario==="intention-revoke"&&items().length===1,"terminal or duplicated intention surfaced");
    check(view().querySelectorAll(".intent-matter-heading").length===1,"same matter must have a single group heading");
    check(b().querySelector(".item-tag")?.innerText==="#交付核验"&&(scenario==="intention-revoke"||a().querySelector(".item-tag")?.innerText==="#价格调研"),"actual source intention tags not the global or shared matter tag");
    if(scenario!=="intention-revoke"){
      check(a().querySelector(".artifact-title").textContent.includes("核对官网当前价格")&&b().querySelector(".artifact-title").textContent.includes("核对官网当前价格"),"latest equal goals not both retained");
      check(a().innerText.includes("甲执行来源")&&b().innerText.includes("乙执行来源"),"independent source titles missing");
      check(!view().innerText.includes("终态不展示目标")&&!view().innerText.includes("甲历史意图"),"ended or old intent exposed on main axis");
      const slots=items().map(x=>x.dataset.intentSlot);
      a().querySelector(".artifact-opening").click();await wait(()=>a()?.querySelector('[aria-label="上一版"]:not(:disabled)'),"exact current intention");
      a().querySelector('[aria-label="上一版"]').click();await wait(()=>a()?.querySelector(".intent-original")?.innerText.includes("甲历史意图"),"previous accepted intention in same slot");
      check(JSON.stringify(slots)===JSON.stringify(items().map(x=>x.dataset.intentSlot))&&a().innerText.includes("甲原验收")&&b().innerText.includes("乙当前验收"),"version navigation altered sibling slot");
      const oldDetail=a().querySelector(".intent-original");check(oldDetail.innerText.includes("验收标准")&&oldDetail.innerText.includes("反例（不应这样做）")&&oldDetail.innerText.includes("只看旧缓存"),"counterexample must not look like a desired instruction");
      a().querySelector('[aria-label="下一版"]').click();await wait(()=>a()?.querySelector(".intent-original")?.innerText.includes("甲当前验收"),"return to real current intention");
    }
    if(scenario==="intention-markdown"){
      const open=a().querySelector(".artifact-opened");
      check(!a().querySelector(".artifact-summary")||!a().querySelector(".artifact-summary").innerText.includes("**")&&!a().querySelector(".artifact-summary").innerText.includes("|"),"compact intent preview must not print an entire raw Markdown document");
      check(open?.querySelector(".intent-original strong")?.textContent==="必须核对"&&open.querySelector(".intent-original ul")&&open.querySelector(".intent-original table")&&open.querySelector(".intent-original pre"),"actual expanded intent must render Markdown");
      check(!open.querySelector(".intent-original img[onerror]"),"unsafe intent HTML executed");
      check(open.scrollWidth<=open.clientWidth+1,"long Markdown intent overflows viewport");
      a().querySelector('[aria-label="上一版"]').click();await wait(()=>a().querySelector(".intent-original strong")?.textContent==="原始份额","exact old Markdown version");
      a().querySelector('[aria-label="下一版"]').click();await wait(()=>a().querySelector(".intent-original table"),"current structured intent restored for actual screenshot");
      result.textContent="PASS";return;
    }
    if(scenario==="intention-cross-bot"){
      holdNext=true;a().querySelector('[aria-label="上一版"]').click();await wait(()=>held,"capture actual old A intent while switching Bot");
      const original="/employees/"+encodeURIComponent(fixture.intentBot)+"/intentions",other="/employees/"+encodeURIComponent(fixture.responsiveBot)+"/intentions";
      history.pushState(null,"",other);history.back();await wait(()=>location.pathname===original,"actual previous Bot route");history.forward();
      await wait(()=>location.pathname===other&&view()?.innerText.includes("暂无正在进行的有效意图"),"other Bot current intentions");
      release();await nextTick();await new Promise(r=>setTimeout(r,80));
      check(!view().innerText.includes("甲历史意图")&&!view().innerText.includes("甲当前验收")&&!view().querySelector(".intent-original"),"late old intent leaked to a different Bot");
      history.back();await wait(()=>location.pathname===original&&a()&&b(),"return to original Bot live intentions");
      check(!view().querySelector(".intent-original"),"obsolete detail reopened");
      result.textContent="PASS";return;
    }
    if(scenario==="intention-live"){
      holdNext=true;a().querySelector('[aria-label="上一版"]').click();await wait(()=>held,"authentic older A detail held before terminal update");
      const ended=await nativeFetch("/__matter_transition/intent-finish-a",{method:"POST"});check(ended.ok,"finish A failed");
      await wait(()=>!a()&&b()&&b().innerText.includes("乙当前验收"),"finished A must vanish while active sibling B remains");
      release();await nextTick();await new Promise(r=>setTimeout(r,80));
      check(!a()&&!view().innerText.includes("甲历史意图")&&!view().querySelector(".intent-original")&&b().innerText.includes("乙当前验收"),"late accepted old detail resurrected finished A");
      const denied=requests.filter(r=>r.path.endsWith("/active-intents")&&r.query.includes("exact="));check(denied.length>0,"no real exact intention lookup");
    }else if(scenario==="intention-revoke"){
      b().querySelector(".artifact-opening").click();await wait(()=>b()?.querySelector('[aria-label="上一版"]:not(:disabled)'),"actual authorized shared B details");
      holdNext=true;b().querySelector('[aria-label="上一版"]').click();await wait(()=>held,"authorized old B captured");
      const revoked=await nativeFetch("/__matter_transition/intent-revoke",{method:"POST"});check(revoked.ok,"revoke failed");release();
      await wait(()=>!view()||!view().innerText.includes("乙当前验收"),"revoked intention still visible");
      check(!view()?.innerText.includes("乙历史意图"),"late private shared intent appeared after revoke");
      result.textContent="PASS";return;
    }else{
      check(!requests.some(x=>x.path.endsWith("/matter-feed")),"intent list should not crawl individual matters");
      const area=view().getBoundingClientRect();check(view().scrollWidth<=view().clientWidth+1&&area.right<=innerWidth+1&&area.left>=-1,"intent UI overflows");
    }
    result.textContent="PASS";return;
  }
  if(coldAnchor){
    await wait(()=>detailVisible()&&location.pathname===directoryURL+"/"+encodeURIComponent(coldAnchor),"cold URL restores exact authorized matter");
    const expected=scenario==="nav-cold"?"乙产物 1":"事项";
    await wait(()=>!panel().querySelector(".detail-scroll")?.innerText.includes("正在读取")&&contents().includes(expected),"cold matter loaded");
    if(scenario==="nav-cold-readonly")check(!panel().querySelector('[aria-label="回复此事项"]'),"read-only cold route acquired reply authority");
    // Recreate the actual application on the same address, rather than
    // treating a synthetically injected selected task as a valid reload.
    app.unmount();app=createVaporApp(App);app.config.errorHandler=e=>errors.push(String(e));app.mount("#app");
    await wait(()=>detailVisible()&&location.pathname===directoryURL+"/"+encodeURIComponent(coldAnchor),"same-address App re-entry restores matter");
    panel().querySelector('[aria-label="返回事项列表"]').click();await wait(()=>directoryVisible()&&!detailVisible()&&location.pathname===directoryURL,"cold detail Back safely replaces directory");
    const other=scenario==="nav-cold-readonly"?fixture.responsiveB:"not-authorized-matter";
    const sentBefore=requests.filter(r=>r.path.includes("/tasks/"+other+"/matter-feed")).length;
    history.pushState(null,"",directoryURL+"/"+encodeURIComponent(other));history.back();
    await wait(()=>location.pathname===directoryURL,"actual browser back to directory");history.forward();
    await wait(()=>requests.some(r=>r.path.endsWith("/matters")&&r.query.includes(encodeURIComponent(other)))&&location.pathname===directoryURL&&directoryVisible()&&!detailVisible(),"invalid/cross-Bot route must clear to directory after server recheck");
    check(requests.filter(r=>r.path.includes("/tasks/"+other+"/matter-feed")).length===sentBefore,"invalid route fetched another task's feed");
    check(!contents().includes("乙产物 1")||scenario==="nav-cold","another Bot matter leaked");
    geometry();result.textContent="PASS";return;
  }
  if(scenario==="navigation"){
    await wait(()=>entry(fixture.responsiveMatterA)&&entry(fixture.responsiveMatterB),"real matter directory");
    const nav=document.querySelector(".employee-tabs"),visible=()=>[...nav.querySelectorAll("button")].filter(b=>b.getClientRects().length);
    const shape=()=>visible().map(b=>[b.querySelector(".tab-name")?.textContent||"more",Math.round(b.getBoundingClientRect().width)]);
    const original=shape(),same=()=>JSON.stringify(shape())===JSON.stringify(original);
    if(innerWidth<768){
      check(nav.scrollWidth<=nav.clientWidth+1&&document.querySelector(".employee-header").getBoundingClientRect().height<=86,"compact common header must not clip");
      check(visible().length>=6&&visible().every(b=>{const r=b.getBoundingClientRect();return r.width>=43&&r.height>=34&&r.height<=40&&b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));}),"mobile should expose five stable, compact, genuinely tappable workspaces plus more");
    }
    const toSettings=async()=>{
      const settings=navTab("设置");if(settings)settings.click();else{
       nav.querySelector(".more-tabs").click();await wait(()=>document.querySelector(".workspace-sheet")?.open,"open other workspaces");
       button(document.querySelector(".workspace-sheet"),"设置").click();
      }
      await wait(()=>location.pathname.endsWith("/settings"),"settings route");
    };
    await toSettings();
    check(same(),"tab widths or membership changed on settings");
    navTab("事项").click();await wait(()=>location.pathname.endsWith("/intent")&&entry(fixture.responsiveMatterB),"matter directory after settings");
    check(same(),"matter tab widths changed");
    await choose(fixture.responsiveMatterB);await wait(()=>contents().includes("乙产物 1"),"selected actual B");
    check(location.pathname.endsWith("/intent/"+encodeURIComponent(fixture.responsiveB)),"selected detail must have a history entry");
    // Independent red: restoring a remembered detail from settings had
    // the same missing parent history layer as the original first opening.
    await toSettings();navTab("事项").click();
    await wait(()=>detailVisible()&&contents().includes("乙产物 1")&&location.pathname.endsWith("/intent/"+encodeURIComponent(fixture.responsiveB)),"restore B from settings");
    history.back();await wait(()=>location.pathname.endsWith("/intent")&&directoryVisible(),"restored detail Back must still return directory");
    if(panel().dataset.wide!=="true")check(!detailVisible(),"restored compact detail remained after Back");
    history.back();await wait(()=>location.pathname.endsWith("/settings"),"only second Back may go to settings");
    history.forward();await wait(()=>location.pathname.endsWith("/intent")&&directoryVisible(),"forward to real directory");
    history.forward();await wait(()=>detailVisible()&&contents().includes("乙产物 1"),"forward to restored B");
    if(innerWidth<768){
      const back=panel().querySelector('[aria-label="返回事项列表"]');back.click();back.click();await wait(()=>directoryVisible()&&!detailVisible()&&location.pathname.endsWith("/intent"),"internal back stays in matters");
      await choose(fixture.responsiveMatterB);await wait(()=>location.pathname.endsWith("/intent/"+encodeURIComponent(fixture.responsiveB)),"second selection route");
    }
    history.back();await wait(()=>location.pathname.endsWith("/intent")&&directoryVisible(),"browser back must return to matter list rather than settings");
    if(panel().dataset.wide!=="true")check(!detailVisible(),"browser back left stale compact detail");
    history.forward();await wait(()=>detailVisible()&&contents().includes("乙产物 1")&&location.pathname.endsWith("/intent/"+encodeURIComponent(fixture.responsiveB)),"browser forward must restore exact matter");
    check(same(),"header geometry shifted after back/forward");geometry();result.textContent="PASS";return;
  }
  if(scenario==="artifacts"||scenario.startsWith("artifact-")){
    const workspace=()=>document.querySelector(".bot-artifacts"),artRows=()=>[...(workspace()?.querySelectorAll("li[data-artifact-key]")||[])],find=name=>artRows().find(e=>e.querySelector(".artifact-title")?.textContent.includes(name)&&(name!=="官网套餐清单"||e.querySelector(".artifact-matter")?.textContent==="官网套餐与额度调查"));
    await wait(()=>workspace()&&artRows().length,"real Bot artifact feed");
    check(navTab("产物")?.getAttribute("aria-current")==="page","artifact is a top-level tab");
    const findMore=async(name)=>{await artifactDirectoryVisible();for(let i=0;i<8&&!find(name)&&workspace().querySelector(".artifact-more");i++){const n=artRows().length;workspace().querySelector(".artifact-more").click();await wait(()=>artRows().length>n||!workspace().querySelector(".artifact-more"),"actual next page");}return find(name);};
    if(scenario.startsWith("artifact-header-")){
      const readonly=scenario.endsWith("readonly"),baseline=params.get("baseline")==="1";
      const measure=(name,container,heading,copy,content)=>{
        const bar=container.querySelector(".publication-action-row"),controls=[...bar.querySelectorAll("button")],rect=e=>e.getBoundingClientRect();
        const h=rect(heading),c=rect(copy),b=rect(bar),p=rect(content);
        const sameLine=b.top<c.bottom&&b.bottom>c.top;
        const data={name,width:innerWidth,headerWidth:Math.round(h.width),headerHeight:Math.round(h.height),bodyOffset:Math.round(p.top-h.top),
          actionOffset:Math.round(b.top-h.top),actionRowHeight:Math.round(b.height),sameLine,titleWidth:Math.round(c.width),controls:controls.length};
        check(heading.scrollWidth<=heading.clientWidth+1&&container.scrollWidth<=container.clientWidth+1,"header layout overflow: "+JSON.stringify(data));
        check(controls.every(el=>rect(el).height>=44&&rect(el).left>=h.left-1&&rect(el).right<=h.right+1),"action touch targets fit the actual content width");
        if(!baseline){
          check(heading.contains(bar),"publication actions do not share the actual heading");
          check(controls.every(el=>rect(el).bottom<=h.bottom+1),"publication actions outside heading");
          if(!sameLine)check(b.top>=c.bottom-1,"a wrapped action group overlaps the title");
          if(sameLine)check(rect(controls[0]).left>=c.right-1,"action row overlaps title text");
          if(name==="short"&&h.width>=530)check(sameLine,"available desktop space was not used: "+JSON.stringify(data));
        }
        return data;
      };
      const detailPanel=()=>workspace().querySelector(".artifact-detail-panel");
      const open=async(row,bodyText)=>{
        await openArtifactRow(row);
        return await wait(()=>{const box=detailPanel();return artifactOpenedFor(row)&&box?.querySelector(".publication-action-row")&&box.innerText.includes(bodyText)&&!box.querySelector(".artifact-notice[role=status]")?box:null;},"actual exact publication content");
      };
      // A native archived report contains genuine old-version text; a shared reader
      // uses a native published report, not an owner-only archive.
      const report=readonly?await findMore("核对平台套餐与模型额度"):await findMore("原始价格报告");
      const reportRow=readonly?artRows().find(r=>r.dataset.artifactKind==="report"&&!r.querySelector(".archived-label")&&r.querySelector(".artifact-title")?.textContent.includes("核对平台套餐与模型额度")):report;
      check(reportRow,"actual authorized report row");
      const reportText=readonly?"官网年付为四十二元":"归档新版：十一元。";
      const inspect=box=>{const heading=box.querySelector(".artifact-detail-heading"),copy=heading.querySelector(".artifact-detail-heading-copy");
        return measure("short",box,heading,copy,box.querySelector(".report-reading"));};
      const box=await open(reportRow,reportText),metrics=[inspect(box)];
      const header=box.querySelector(".artifact-detail-heading"),copy=header.querySelector(".artifact-detail-heading-copy");
      check(copy.querySelector("h2")?.textContent.trim()&&copy.querySelector(".artifact-matter")?.getClientRects().length,"exact title and matter link preserved");
      if(!baseline){
        // Native Tab and Enter through CDP (no synthetic click event) on
        // the same three authorized action buttons.
        const buttons=[...box.querySelectorAll(".publication-action-row button")];
        check(buttons.map(b=>b.textContent.trim()).join("|")==="HTML 预览|导出|"+(readonly?"查看批注":"批注"),"exact tool labels/permissions");
        buttons[0].focus({preventScroll:true});check(document.activeElement===buttons[0],"preview keyboard focus");
        result.textContent="press-tab:header-export";await wait(()=>document.activeElement===buttons[1],"Tab to export");
        result.textContent="press-tab:header-note";await wait(()=>document.activeElement===buttons[2],"Tab to annotation");
        result.textContent="press-key:Enter:header-note";await wait(notesModal,"Enter opens the exact version's annotation");
        if(readonly)check(!notesModal().querySelector("textarea")&&!button(notesModal(),"仅保存批注"),"reader must not acquire annotation write permission");
        await closeNotes();result.textContent="pending";
        buttons[1].focus({preventScroll:true});result.textContent="press-key:Enter:header-export";
        const menu=await wait(()=>box.querySelector('.publication-export[role=menu]'),"Enter opens real export menu");
        check(menu.querySelectorAll("button[role=menuitem]").length===4&&menu.scrollWidth<=menu.clientWidth+1,"four real export options available");
        buttons[1].click();await wait(()=>!box.querySelector(".publication-export"),"close export menu");result.textContent="pending";
        if(!readonly&&innerWidth===1280){
          await verifyPreviewExport(box,reportText,["归档初版：十二元"],true);
        }
      }
      const long=await findMore(fixture.densityLongTitle.slice(0,20));
      check(long,"actual long-title native step");
      const longBox=await open(long,"实际长标题产物的原始内容。"),longHead=longBox.querySelector(".artifact-detail-heading"),longCopy=longHead.querySelector(".artifact-detail-heading-copy");
      check(longCopy.querySelector("h2")?.textContent===fixture.densityLongTitle,"long title never truncated or clipped");
      metrics.push(measure("long",longBox,longHead,longCopy,longBox.querySelector(".artifact-detail-column .markdown-body")||longBox.querySelector(".artifact-reading")||longBox.querySelector(".artifact-opened")));
      const sticky=workspace().querySelector(".artifact-toolbar");check(sticky&&getComputedStyle(sticky).position==="sticky","directory header lost sticky positioning");
      if(!baseline&&!readonly){
        longHead.querySelector(".artifact-matter").click();
        await wait(()=>panel()?.querySelector(".unified-timeline")&&selectedEntry()?.dataset.matterId===fixture.dotMatter,"original artifact links to exact matter timeline");
        const node=await wait(()=>[...panel().querySelectorAll('.feed li[data-kind="step"] .milestone-link')].find(e=>e.querySelector(".milestone-title")?.textContent.trim()===fixture.densityLongTitle),"actual long publication in original matter");
        node.scrollIntoView({block:"center"});await nextTick();const before=panel().querySelector(".detail-scroll").scrollTop;
        node.click();const article=await wait(()=>{const a=panel()?.querySelector("article.opened");return a?.querySelector(".opened-publication-heading")&&a.innerText.includes("实际长标题产物的原始内容。")?a:null;},"same original publication in matter detail");
        metrics.push(measure("matter-long",article,article.querySelector(".opened-publication-heading"),article.querySelector(".opened-publication-copy"),article.querySelector(".markdown-body")||article.lastElementChild));
        check(button(article,"HTML 预览")&&button(article,"导出")&&button(article,"批注"),"original matter detail lost authorized publication actions");
        button(article,"批注").click();await wait(notesModal,"original matter's exact annotation opens");await closeNotes();
        const back=panel().querySelector(".detail-header .return-record"),title=panel().querySelector(".matter-heading h2");
        check(back&&panel().querySelectorAll(".return-record").length===1&&!article.querySelector(".opened-bar,.return-record"),"one actual title-level back action, no dedicated return row");
        const b=back.getBoundingClientRect(),h=title.getBoundingClientRect();check(b.right<=h.left+1&&b.top<h.bottom&&b.bottom>h.top&&b.width>=40&&b.height>=40,"return at the heading's left with usable touch target");
        back.focus({preventScroll:true});result.textContent="press-key:Enter:matter-header-back";
        await wait(()=>panel().querySelector(".unified-timeline"),"keyboard return to exact original timeline");
        check(Math.abs(panel().querySelector(".detail-scroll").scrollTop-before)<=2,"return restores original reading position");check(document.activeElement?.closest("[data-timeline-key]")?.dataset.timelineKey===node.closest("[data-timeline-key]").dataset.timelineKey,"keyboard return restores focus to original publication node");
        result.textContent="pending";navTab("产物").click();await wait(()=>workspace()&&artRows().length,"return to artifact directory");
      }
      // Reopen the exact short report for evidence screenshots and to prove
      // header actions continue to be tied to the selected publication.
      await artifactDirectoryVisible();
      const reopenRow=artRows().find(r=>r.dataset.artifactKey===reportRow.dataset.artifactKey)||await findMore(readonly?"核对平台套餐与模型额度":"原始价格报告");
      const reopened=await open(reopenRow,reportText);
      check(reopened.querySelector(".publication-action-row")?.querySelectorAll("button").length===3,"newly selected report lost actions");
      detailPanel().scrollTop=0;await nextTick();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      result.textContent="PASS_HEADER "+JSON.stringify(metrics);return;
    }
    if(scenario==="artifact-directory-compact"){
      const archive=await findMore("原始价格报告"),latest=await findMore("官网套餐清单"),long=await findMore(fixture.densityLongTitle.slice(0,20));
      check(archive&&latest&&long,"actual archive subject first and named native artifacts intact");
      const longTitle=long.querySelector(".artifact-title-text"),longButton=long.querySelector(".artifact-opening");
      check(longTitle?.textContent.startsWith(fixture.densityLongTitle.slice(0,20))&&longTitle.scrollWidth>longTitle.clientWidth&&longButton.title.startsWith(longTitle.textContent+"\n")&&longButton.getAttribute("aria-label")===longTitle.textContent&&longButton.title.includes("实际长标题产物的原始内容"),"real long artifact title visibly ellipsizes and remains fully available as published");
      check(archive.querySelector(".artifact-type")?.textContent==="报告"&&archive.querySelector(".archived-label")?.innerText==="归档","real archival type retained as metadata");
      check(archive.querySelector(".artifact-matter")?.getAttribute("aria-label").includes("历史独立记录")&&archive.querySelector(".item-tag")?.innerText==="#历史资料","actual matter and archive tag preserved");
      const reports=artRows().filter(r=>r.dataset.artifactKind==="report"&&!r.querySelector(".archived-label"));
      check(reports.length>=2&&reports.every(r=>!["归档报告","结论报告"].includes(r.querySelector(".artifact-title")?.textContent.trim())),"published report subject, not generic type, should lead");
      const opening=latest.querySelector(".artifact-opening");
      check(opening.title.includes("四十二元")&&!opening.title.includes("四十八元")&&opening.getAttribute("aria-description").includes("四十二元")&&!opening.getAttribute("aria-description").includes("四十八元"),"latest exact summary remains available to hover and assistive reading");
      await artifactDirectoryVisible();
      const column=workspace().querySelector(".artifact-column"),sample=artRows();
      const rowHeights=sample.map(r=>Math.round(r.querySelector(".artifact-row").getBoundingClientRect().height));
      check(Math.max(...rowHeights)<=82&&Math.min(...rowHeights)>=59,"two-line directory row density and useful click height: "+JSON.stringify(rowHeights));
      for(const row of sample){
        const title=row.querySelector(".artifact-title-text"),button=row.querySelector(".artifact-opening"),meta=row.querySelector(".artifact-directory-meta"),matter=row.querySelector(".artifact-matter"),clock=row.querySelector(".artifact-clock");
        check(title&&button&&meta&&matter&&clock,"actual directory row structure");
        check(title.textContent===button.getAttribute("aria-label")&&button.title.startsWith(title.textContent+"\n")&&!title.parentElement.hasAttribute("title")&&getComputedStyle(title).textOverflow==="ellipsis"&&getComputedStyle(title).whiteSpace==="nowrap","long full title accessible without wrapping");
        check(getComputedStyle(meta).flexWrap==="nowrap"&&meta.scrollWidth<=meta.clientWidth+1,"one metadata line must fit the directory: "+meta.innerText);
        check(button.getBoundingClientRect().height>=34&&matter.getBoundingClientRect().height>=24&&matter.getBoundingClientRect().width>=24,"directory hit targets too small");
        check(/^\d{2}:\d{2}$/.test(clock.innerText),"day already supplied by section; row shows exact time");
        check(!row.querySelector(".artifact-summary"),"body excerpt must not add a third directory line");
      }
      const dates=[...column.querySelectorAll(".artifact-date")];
      check(dates.length&&dates.every(d=>d.getBoundingClientRect().height+parseFloat(getComputedStyle(d).marginTop)+parseFloat(getComputedStyle(d).marginBottom)<=31),"date separators are compact");
      check(column.scrollWidth<=column.clientWidth+1,"horizontal directory overflow");
      archive.scrollIntoView({block:"center",inline:"nearest"});
      await nextTick();result.textContent="PASS";return;
    }
    const newest=await findMore("官网套餐清单");check(newest,"same-family latest real artifact missing");
    check(artRows().filter(e=>e.querySelector(".artifact-title")?.textContent.includes("官网套餐清单")&&e.querySelector(".artifact-matter")?.textContent==="官网套餐与额度调查").length===1,"same version family has duplicate main slot");
    check(artRows().some(e=>e.querySelector(".artifact-title")?.textContent.includes("官网套餐清单")&&e.querySelector(".artifact-matter")?.textContent==="核对平台套餐与模型额度"),"independent same-name artifact was incorrectly collapsed");
    const newestSummary=newest.querySelector(".artifact-opening");check(newestSummary.title.includes("四十二元")&&!newestSummary.title.includes("四十八元")&&newestSummary.getAttribute("aria-description").includes("四十二元")&&!newestSummary.getAttribute("aria-description").includes("四十八元"),"latest accessible summary must be current only");
    const originalSlots=artRows().map(e=>e.dataset.artifactKey);
    await openArtifactRow(newest);await wait(()=>artifactOpenedFor(newest)?.querySelector('[aria-label="上一版"]:not(:disabled)'),"actual current artifact detail");
    artifactOpenedFor(newest)?.querySelector('[aria-label="上一版"]').click();await wait(()=>artifactOpenedFor(newest)?.innerText.includes("四十八元"),"old version in same display slot");
    check(JSON.stringify(artRows().map(e=>e.dataset.artifactKey))===JSON.stringify(originalSlots),"version navigation created another slot");
    artifactOpenedFor(newest)?.querySelector('[aria-label="下一版"]').click();await wait(()=>artifactOpenedFor(newest)?.innerText.includes("四十二元"),"next returns current original");
    if(scenario==="artifact-cross-bot"){
      holdNext=true;artifactOpenedFor(newest)?.querySelector('[aria-label="上一版"]').click();await wait(()=>held,"capture actual older artifact while changing Bot");
      const previousURL="/employees/"+encodeURIComponent(fixture.botId)+"/artifacts",otherURL="/employees/"+encodeURIComponent(fixture.responsiveBot)+"/artifacts";
      history.pushState(null,"",otherURL);history.back();await wait(()=>location.pathname===previousURL,"actual browser return before cross-Bot");
      history.forward();await wait(()=>location.pathname===otherURL&&workspace()&&find("甲产物 18"),"other Bot real artifact stream");
      release();await nextTick();await new Promise(r=>setTimeout(r,50));
      check(!workspace().innerText.includes("官网套餐清单")&&!workspace().innerText.includes("四十八元")&&![...workspace().querySelectorAll(".artifact-opening")].some(el=>el.title.includes("四十八元")||el.getAttribute("aria-description")?.includes("四十八元"))&&!workspace().querySelector(".artifact-opened"),"late old Bot artifact leaked into new scope");
      history.back();await wait(()=>location.pathname===previousURL&&workspace()&&find("官网套餐清单"),"return to original Bot actual artifact stream");
      check(!workspace().querySelector(".artifact-opened"),"old exact detail reopened by late response");result.textContent="PASS";return;
    }
    if(scenario==="artifact-readonly"){
      check(!artRows().some(e=>e.querySelector(".archived-label")),"owner-only old archive exposed to shared viewer");
      check(!requests.some(r=>r.path.endsWith("/matter-feed")),"global artifact screen crawled individual matters");
      result.textContent="PASS";return;
    }
    if(scenario==="artifact-revoke"){
      holdNext=true;artifactOpenedFor(newest)?.querySelector('[aria-label="上一版"]').click();await wait(()=>held,"captured authenticated older artifact response");
      const revoke=await nativeFetch("/__matter_fixture_revoke",{method:"POST"});check(revoke.ok,"revoke fixture failed");release();
      await wait(()=>!workspace()||!workspace().innerText.includes("官网套餐清单"),"revoked artifact screen must clear");
      check(!workspace()?.innerText.includes("四十八元"),"late previous-version response leaked after revocation");result.textContent="PASS";return;
    }
    const archive=await findMore("原始价格报告");check(archive&&archive.querySelector(".artifact-type")?.textContent==="报告"&&archive.querySelector(".archived-label"),"real saved archive report must retain archival kind while using its subject");check(archive.querySelector(".item-tag")?.innerText==="#历史资料","archive used the active filter or root tag");
    async function clickOriginalArtifactTitle(row){
      await artifactDirectoryVisible();
      const current=artRows().find(x=>x.dataset.artifactKey===row.dataset.artifactKey);
      const opening=current?.querySelector(".artifact-opening"),title=opening?.querySelector(".artifact-title");
      check(title?.getClientRects().length&&opening instanceof HTMLButtonElement&&!opening.disabled,"actual original artifact title is a direct actionable button");
      check(!opening.innerText.includes("查看原报告")&&!opening.innerText.includes("查看原产物"),"redundant action-as-summary instead of the already actionable original title");
      const start=requests.length,key=current.dataset.artifactKey;
      title.click();
      await wait(()=>artifactOpenedFor(current)&&!artifactOpenedFor(current)?.querySelector("[role=status]")&&requests.slice(start).some(r=>r.path.endsWith("/artifact-feed")&&new URLSearchParams(r.query).get("exact")===key&&r.status===200),"actual title click reads exact authorized artifact");
      check(requests.slice(start).filter(r=>r.path.endsWith("/artifact-feed")&&new URLSearchParams(r.query).get("exact")===key).length===1,"one original-title click must perform exactly one source read");
      check(!requests.slice(start).some(r=>r.method==="POST"&&r.path.endsWith("/messages")),"viewing an original title dispatched a task");
    }
    if(scenario==="artifact-preview")await clickOriginalArtifactTitle(archive);else await openArtifactRow(archive);
    await wait(()=>artifactOpenedFor(archive)?.innerText.includes("归档新版：十一元"),"archived report actual latest snapshot");
    artifactOpenedFor(archive)?.querySelector('[aria-label="上一版"]').click();await wait(()=>artifactOpenedFor(archive)?.innerText.includes("归档初版：十二元"),"exact old archived body");
    const file=[...(artifactOpenedFor(archive)?.querySelectorAll(".artifact-files a")||[])].find(e=>e.textContent.includes("历史来源.txt"));check(file,"old original attachment missing");
    const bytes=await nativeFetch(file.getAttribute("href"));check(bytes.ok&&(await bytes.text())==="原始附件","old attachment changed to latest");
    if(scenario==="artifact-preview"){
      const zip=[...(artifactOpenedFor(archive)?.querySelectorAll(".artifact-files a")||[])].find(e=>e.textContent.includes("下载原版网页（ZIP）"));check(zip,"exact original report preview archive missing");
      const zipRes=await nativeFetch(zip.getAttribute("href"));check(zipRes.ok&&(await zipRes.arrayBuffer()).byteLength>14,"cannot download original frozen preview archive");
      artifactOpenedFor(archive)?.querySelector('[aria-label="下一版"]').click();await wait(()=>artifactOpenedFor(archive)?.innerText.includes("归档新版：十一元"),"latest report loaded");
      check(!artifactOpenedFor(archive)?.innerText.includes("下载原版网页（ZIP）"),"new report borrowed old preview");
      for(const [title,expected] of [["历史纯网页","旧版纯网页内容"],["原生纯网页","当前真实纯网页内容"]]){
        const row=await findMore(title);check(row,title+" missing from actual artifact timeline");
        await clickOriginalArtifactTitle(row);const link=await wait(()=>[...(artifactOpenedFor(row)?.querySelectorAll(".artifact-files a")||[])].find(a=>a.textContent.includes("打开原网页预览")),title+" original preview link");
        check(!artifactOpenedFor(row)?.innerText.includes("原文未留存"),"pure original HTML falsely shown as missing");
        const html=await nativeFetch(link.getAttribute("href"));check(html.ok&&(await html.text()).includes(expected),title+" must read original authenticated preview bytes");
        row.scrollIntoView({block:"center"});
        if(title==="原生纯网页"){
          const section=artifactOpenedFor(row);check(button(section,"批注"),"native step direct annotation missing");
          const note="原版批注 原生网页";
          await saveSelectedNote(section,note,title);
          const latest=await findMore(title);
          if(!artifactOpenedFor(latest))await openArtifactRow(latest);
          const reopened=await wait(()=>artifactOpenedFor(latest)?.querySelector(".publication-actions")&&artifactOpenedFor(latest),"native step original re-opened");
          await verifyNotes(reopened,note);
        }
      }
      result.textContent="PASS";return;
    }
    if(scenario==="artifact-versions"){
      const old=artifactOpenedFor(archive);check(button(old,"HTML 预览")&&button(old,"导出")&&button(old,"批注"),"artifact direct exact toolbar absent");
      const note="原版批注 归档 "+innerWidth;
      await saveSelectedNote(old,note,"历史来源.txt");await verifyNotes(old,note);
      artifactOpenedFor(archive)?.querySelector('[aria-label="下一版"]').click();await wait(()=>artifactOpenedFor(archive)?.innerText.includes("归档新版：十一元"),"real current artifact");
      await verifyNotes(artifactOpenedFor(archive),null);
      archive.scrollIntoView({block:"start"});result.textContent="PASS";return;
    }
    // Hold a genuine exact response across a tab switch. The stale request
    // must never restore an obsolete card after its component is destroyed.
    holdNext=true;await openArtifactRow(newest);await wait(()=>held,"hold old exact response");
    navTab("对话").click();await wait(()=>!workspace(),"artifact workspace unmounted on tab switch");release();held=false;
    navTab("产物").click();await wait(()=>workspace()&&find("官网套餐清单"),"fresh artifact list after tab switch");
    check(!workspace().querySelector(".artifact-opened"),"late exact detail recreated obsolete card");
    const latest=find("官网套餐清单"),artifactKey=latest.dataset.artifactKey;
    const base="/api/employees/"+encodeURIComponent(fixture.botId);
    const original=await nativeFetch(base+"/artifact-feed?exact="+encodeURIComponent(artifactKey)),source=(await original.json()).card;
    check(original.ok&&source?.key===artifactKey&&source.nativeKey&&source.current&&source.matter.id===fixture.dotMatter&&source.matter.anchor===fixture.dotRoot,"authenticated exact artifact belongs to the intended original matter");
    const navigationStart=requests.length,feedPath=base+"/tasks/"+encodeURIComponent(fixture.dotRoot)+"/matter-feed";
    latest.querySelector(".artifact-matter").click();
    await wait(()=>panel()&&detailVisible()&&selectedEntry()?.dataset.matterId===fixture.dotMatter&&location.pathname==="/employees/"+encodeURIComponent(fixture.botId)+"/intent/"+encodeURIComponent(fixture.dotRoot)&&panel().querySelector(".matter-heading h2")?.innerText==="官网套餐与额度调查"&&requests.slice(navigationStart).some(r=>r.path===feedPath&&new URLSearchParams(r.query).get("lane")==="timeline"&&r.status===200)&&panel().querySelector(".unified-timeline"),"artifact links back to exact matter");
    check(!panel().querySelector(".matter-history,.matter-products,.matter-intents"),"no separate publication list or folded duplicate chronology");
    const timelineLink=await wait(()=>[...panel().querySelectorAll('.feed li[data-kind="step"] .milestone-link')].find(b=>b.getClientRects().length&&b.querySelector(".milestone-title")?.innerText.trim()==="官网套餐清单"),"same original publication directly accessible in one timeline");
    const recordStart=requests.length;timelineLink.click();
    await wait(()=>panel().querySelector("article.opened h3")?.innerText==="官网套餐清单"&&panel().querySelector("article.opened")?.innerText.includes("修订版：套餐年付四十二元。")&&requests.slice(recordStart).some(r=>r.path===feedPath&&new URLSearchParams(r.query).get("exact")===source.nativeKey&&r.status===200),"original chronology opens the same exact published source");
    check(!panel().querySelector("article.opened").innerText.includes("初版：套餐年付四十八元。"),"current matter record mixed with obsolete version");
    panel().querySelector(".return-record").click();await wait(()=>panel().querySelector(".unified-timeline"),"return to original chronology");
    panel().querySelector('[aria-label="事项菜单"]').click();await wait(()=>button(panel(),"查看此事项产物"),"actual matter artifact menu");button(panel(),"查看此事项产物").click();
    await wait(()=>workspace()&&find("官网套餐清单")&&workspace().innerText.includes("全部产物"),"focus from same matter");
    const focusReq=requests.filter(r=>r.path.endsWith("/artifact-feed")).at(-1);check(focusReq.query.includes("matter="+fixture.dotMatter),"wrong scoped matter artifact query");
    check(artRows().every(e=>e.querySelector(".artifact-matter")?.innerText.includes("官网套餐与额度调查")),"another matter in focused artifacts");
    const area=workspace().getBoundingClientRect();check(workspace().scrollWidth<=workspace().clientWidth+1&&area.left>=-1&&area.right<=innerWidth+1,"artifact layout overflow");
    result.textContent="PASS";return;
  }
  if(scenario==="responsive-reply"){
    await wait(()=>entry(fixture.responsiveMatterA)&&entry(fixture.responsiveMatterB),"both real private matters");
    await choose(fixture.responsiveMatterA);await wait(()=>contents().includes("甲产物 18")&&panel().querySelector('[aria-label="回复此事项"]'),"A reply");
    const a=panel().querySelector('[aria-label="回复此事项"]');a.value="仅保留甲草稿";a.dispatchEvent(new Event("input",{bubbles:true}));await nextTick();
    await choose(fixture.responsiveMatterB);await wait(()=>contents().includes("乙产物 1")&&panel().querySelector('[aria-label="回复此事项"]'),"B reply");
    const b=panel().querySelector('[aria-label="回复此事项"]');check(b.value==="","A draft leaked into B");
    b.value=fixture.responsiveNote;b.dispatchEvent(new Event("input",{bubbles:true}));await nextTick();
    panel().querySelector('[aria-label="发送事项回复"]').click();await wait(()=>contents().includes("已发送"),"B real send acknowledgment");
    const posts=requests.filter(r=>r.body?.matterReply);
    check(posts.length===1&&posts[0].body.matterReply.matterId===fixture.responsiveMatterB&&posts[0].body.matterReply.anchorTaskId===fixture.responsiveB,"B reply sent to wrong matter identity");
    await choose(fixture.responsiveMatterA);await wait(()=>panel().querySelector('[aria-label="回复此事项"]')?.value==="仅保留甲草稿"&&contents().includes("甲产物 18"),"A draft lost after B send");
    geometry();result.textContent="PASS";return;
  }
  if(scenario==="responsive"||scenario==="responsive-reading"){
    await wait(()=>entries().length>=18&&entry(fixture.responsiveMatterA)&&entry(fixture.responsiveMatterB),"real multi-matter responsive list",25000);
    const head=document.querySelector(".employee-header"),headerBox=()=>[head,head.querySelector(".identity-avatar"),head.querySelector(".identity-text"),head.querySelector(".employee-tabs"),navTab("事项")].map(e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height];});
    const initial=headerBox();
    check(initial.every(r=>r[2]>0&&r[3]>0),"common header identity/tab missing");
    const size=()=>Math.round(panel().getBoundingClientRect().width),wide=()=>panel().dataset.wide==="true";
    check(wide()===(size()>=760),"wrong container mode "+size());
    const initialWide=wide();
    const countReads=()=>requests.filter(r=>r.path.endsWith("/matter-feed")||r.path.endsWith("/matters")).length;
    const pick=async(id,options)=>{if(directoryVisible())entry(id)?.scrollIntoView({block:"nearest"});await choose(id,options);};
    const edit=(input,value)=>{input.value=value;input.dispatchEvent(new Event("input",{bubbles:true}));};
    const input=()=>panel().querySelector('[aria-label="回复此事项"]'),scroll=()=>panel().querySelector(".detail-scroll");
    await pick(fixture.responsiveMatterA);await wait(()=>contents().includes("甲产物 18")&&input(),"A actual timeline & reply");
    check(panel().querySelector(".timeline-heading").getBoundingClientRect().top<=(initialWide?220:245),"matter header takes too much vertical space");
    if(innerWidth<=390){
      const heading=panel().querySelector(".matter-heading"),state=heading.querySelector(".matter-status"),tag=heading.querySelector(".matter-tag");
      check(heading.querySelector("h2").innerText==="甲事项：跨平台调研与独立产物"&&state.innerText==="正在推进"&&tag.innerText==="#调研组","mobile header must retain actual title, status and tag");
      check(Math.abs(state.getBoundingClientRect().top-tag.getBoundingClientRect().top)<4,"mobile status and short tag must share a row");
      check(!heading.querySelector(".attention-toggle")&&!panel().querySelector(".personal-requests"),"ordinary progress must not create follow control or personal reminder");
      check(heading.scrollWidth<=heading.clientWidth+1&&panel().querySelector(".timeline-heading").getBoundingClientRect().top<=245,"mobile header exceeds original bound");
    }
    check([...panel().querySelectorAll(".feed li[data-kind]")].length>=15,"real A long feed did not load");
    edit(input(),"甲事项本地未发草稿");await nextTick();
    scroll().scrollTop=scroll().scrollHeight;await new Promise(r=>setTimeout(r,80));const aTop=scroll().scrollTop;
    check(aTop>100,"A did not actually scroll");
    const aInput=input();aInput.focus();const aBox=()=>input()?.getBoundingClientRect();
    check(aBox().height>=44&&aBox().bottom<=innerHeight+1,"touchable same matter footer");
    if(innerWidth>=1280){
      const shell=panel().closest(".employee-conversation-surface"), divider=shell.querySelector('[aria-label="调整对话与工作区宽度"]');
      check(divider,"real desktop split for responsive container test");
      const old=shell.style.getPropertyValue("--workspace-panel-width"),calls=countReads(),max=Number(divider.getAttribute("aria-valuemax"));
      const widths=[480,580,650,740,760,820].filter(w=>w<=max);
      if(innerWidth===1920)check(widths.includes(650)&&widths.includes(740)&&widths.includes(760)&&widths.includes(820),"both actual width thresholds remain tested");
      for(const width of widths){
        shell.style.setProperty("--workspace-panel-width",width+"px");
        await wait(()=>size()===width&&wide()===(width>=760),"actual container threshold "+width);
        await new Promise(r=>setTimeout(r,70));
        check(detailVisible()&&directoryVisible()===(width>=760),"pane arrangement disagrees with actual width");
        check(input()===aInput&&document.activeElement===aInput&&aInput.value==="甲事项本地未发草稿","resize stole focus or draft");
        check(countReads()===calls,"resize created extra network read");geometry();
      }
      shell.style.setProperty("--workspace-panel-width",old);
      await wait(()=>wide()===initialWide,"restore actual container");
    }
    // Native Tab, not a synthetic KeyboardEvent. No disabled header placeholder or
    // hidden directory item may steal focus.
    const menu=panel().querySelector('[aria-label="事项菜单"]');menu.focus({preventScroll:true});
    result.textContent="press-tab:responsive";await wait(()=>document.activeElement!==menu,"real keyboard Tab failed");
    result.textContent="pending";check(document.activeElement?.getClientRects().length,"Tab moved into hidden controls");
    scroll().scrollTop=scroll().scrollHeight;await new Promise(r=>setTimeout(r,80));const beforeB=scroll().scrollTop;check(beforeB>100,"A actual scroll before B selection");
    const feedReads=()=>requests.filter(r=>r.path.endsWith("/matter-feed")&&!r.query.includes("exact=")).length;
    const bReads=feedReads();await pick(fixture.responsiveMatterB);await wait(()=>contents().includes("乙产物 1")&&input(),"B actual timeline");
    check(feedReads()===bReads+1,"B selection issued duplicate feed reads");
    check(!contents().includes("甲产物 18")&&input().value==="","B inherited A results or draft");
    edit(input(),"乙事项本地草稿");await nextTick();
    await pick(fixture.responsiveMatterA);await wait(()=>contents().includes("甲产物 18")&&input()?.value==="甲事项本地未发草稿","A draft lost across matter selection");
    await wait(()=>Math.abs(scroll().scrollTop-beforeB)<8,"A scroll not restored, expected "+beforeB+", got "+scroll().scrollTop);geometry();
    const keep=headerBox();navTab("对话").click();await wait(()=>document.querySelector(".chat-composer")?.getClientRects().length,"chat tab not available");
    check(head===document.querySelector(".employee-header"),"chat replaced common header");
    const chat=headerBox();check(keep.every((r,i)=>r.every((v,j)=>Math.abs(v-chat[i][j])<2)),"common header geometry changed on chat tab");
    check(!panel()?.getClientRects().length&&!panel().querySelector(".feed li[data-kind]"),"hidden tab retained rendered report content");
    navTab("事项").click();await wait(()=>detailVisible()&&contents().includes("甲产物 18")&&input()?.value==="甲事项本地未发草稿","matter reactivation failed");
    check(head===document.querySelector(".employee-header")&&keep.every((r,i)=>r.every((v,j)=>Math.abs(v-headerBox()[i][j])<2)),"matter header shifted on return");
    await wait(()=>Math.abs(scroll().scrollTop-beforeB)<8,"A scroll lost after header tab switch");
    check([...panel().querySelectorAll(".directory-avatar")].length===0,"duplicate BOT heading");
    if(scenario==="responsive-reading"){
     // The history must open because the user left it open, not because
     // the fixture clicked its disclosure after a clamped scroll restore.
     // A different matter can independently stay collapsed.
     await pick(fixture.responsiveMatterB,{openHistory:false});
     await wait(()=>contents().includes("乙产物 1")&&panel().querySelector(".unified-timeline"),"B restored independently");
     check(!panel().querySelector(".matter-history")&&panel().querySelectorAll(".unified-timeline").length===1,"B is a single direct timeline");
     await pick(fixture.responsiveMatterA,{openHistory:false});
     await wait(()=>panel().querySelector(".unified-timeline")&&contents().includes("甲产物 18"),"A history restored without an extra click");
     await wait(()=>Math.abs(scroll().scrollTop-beforeB)<8,"A reading position lost when revisiting its expanded history");
     for(const tab of ["产物","意图"]){
       navTab(tab).click();
       await wait(()=>document.querySelector(tab==="产物"?".bot-artifacts:not(.bot-intentions)":".bot-intentions")?.getClientRects().length,"actual "+tab+" workspace");
       check(!panel()?.getClientRects().length&&!panel().querySelector(".feed li[data-kind]"),"inactive matter retained report content on "+tab);
       const reads=feedReads();
       navTab("事项").click();
       await wait(()=>detailVisible()&&panel().querySelector(".unified-timeline")&&contents().includes("甲产物 18"),"matter restored from "+tab+" without opening history again");
       await wait(()=>Math.abs(scroll().scrollTop-beforeB)<8,"A reading position lost after "+tab);
       check(feedReads()>reads,"restored matter omitted a fresh scoped read");
     }
     await pick(fixture.responsiveMatterB,{openHistory:false});
     await wait(()=>contents().includes("乙产物 1")&&panel().querySelector(".unified-timeline"),"B reopened at its own overview");
     check(!panel().innerText.includes("甲产物 18"),"A state leaked to B");
     await pick(fixture.responsiveMatterA,{openHistory:false});
     await wait(()=>contents().includes("甲产物 18")&&input()?.value==="甲事项本地未发草稿"&&panel().querySelector(".unified-timeline"),"A original view and draft");
     await wait(()=>Math.abs(scroll().scrollTop-beforeB)<8,"A final reading position");
    }
    const reply=panel().querySelector(".matter-reply"),column=panel().querySelector(".detail-column");
    check(reply&&Math.abs(reply.getBoundingClientRect().left-(column.getBoundingClientRect().left+parseFloat(getComputedStyle(column).paddingLeft)))<3,"reply not aligned with matter content: "+reply?.getBoundingClientRect().left+" vs "+(column.getBoundingClientRect().left+parseFloat(getComputedStyle(column).paddingLeft)));geometry();
    // All scroll restoration assertions above still run. End mobile evidence
    // at the actual header (not the bottom of the long timeline).
    if(innerWidth<=390){scroll().scrollTop=0;await wait(()=>scroll().scrollTop===0,"actual header visible for final evidence");}
    result.textContent="PASS";return;
  }
  if(scenario==="dot-directory"||scenario==="dot"||scenario==="dot-reply"){
    await wait(()=>entries().some(e=>e.dataset.matterId===fixture.dotMatter),"genuine Dot-style directory");
    const row=entry(fixture.dotMatter);check(row.querySelector(".entry-preview").innerText.includes("六种模型")||row.querySelector(".entry-preview").innerText.includes("模型"),"real recent summary not shown");
    check(document.querySelector(".employee-header .identity-avatar")?.getClientRects().length&&!panel().querySelector(".directory-avatar"),"shared BOT identity missing or duplicated");
    const style=getComputedStyle(row);check(style.borderTopWidth==="0px"&&style.borderRadius==="0px","directory is still a card stack");
    if(scenario==="dot-directory"){check(directoryVisible()&&!detailVisible(),"mobile directory needs independent screen");geometry();result.textContent="PASS";return;}
    await choose(fixture.dotMatter);await wait(()=>contents().includes("官网套餐清单")&&contents().includes("模型目录")&&contents().includes("核实模型最新倍率"),"genuine latest milestones");
    const rows=[...panel().querySelectorAll(".feed li")];check(rows.at(-1).innerText.includes("事项开始"),"real creation node missing from chronological tail");
    check(rows.some(e=>e.querySelector(".milestone-dot.done"))&&rows.some(e=>e.querySelector(".milestone-dot:not(.done)")),"real terminal and ongoing markers missing");
    check(rows.every(e=>getComputedStyle(e).borderTopWidth==="0px"),"progress still has large cards");
    const xs=rows.map(e=>e.querySelector("h3,.milestone-title,.timeline-activity .title,.event-label strong").getBoundingClientRect().left);
    check(Math.max(...xs)-Math.min(...xs)<2,"progress text must align along a single rail");
    check(document.querySelector(".employee-header .identity-avatar")?.getClientRects().length&&!panel().querySelector(".directory-avatar"),"shared header identity missing or duplicated");
    check(contents().includes("修订版：套餐年付四十二元。")&&!contents().includes("初版：套餐年付四十八元。"),"main timeline must not expand older body");
    const input=panel().querySelector('[aria-label="回复此事项"]');check(input&&input.getBoundingClientRect().bottom<=innerHeight+1&&!contents().includes("调整委托请在对话中说明"),"fixed scoped reply unavailable");geometry();
    if(scenario==="dot-reply"){
      input.value=fixture.dotNote;input.dispatchEvent(new Event("input",{bubbles:true}));await nextTick();
      panel().querySelector('[aria-label="发送事项回复"]').click();await wait(()=>button(panel(),"重试"),"lost ack not surfaced");button(panel(),"重试").click();
      await wait(()=>contents().includes("已发送"),"successful idempotent reply not acknowledged");
      const posts=requests.filter(r=>r.body?.matterReply);check(posts.length===2&&posts[0].body.clientMessageId===posts[1].body.clientMessageId&&posts.every(r=>r.body.matterReply.matterId===fixture.dotMatter&&r.body.matterReply.anchorTaskId===fixture.dotRoot),"wrong scope or duplicate ID");
    }
    result.textContent="PASS";return;
  }
  if(scenario==="rsi-natural-control"){
    const target=fixture.naturalControlBots[innerWidth===1280?1280:390];
    await wait(()=>entries().some(e=>e.dataset.matterId===target.matter),"current native owner matter");
    await choose(target.matter);
    const input=await wait(()=>panel().querySelector('[aria-label="回复此事项"]'),"original matter reply");
    input.value="暂停这个事项的持续改进";input.dispatchEvent(new Event("input",{bubbles:true}));await nextTick();
    panel().querySelector('[aria-label="发送事项回复"]').click();
    await wait(()=>panel()?.innerText.includes("已暂停"),"natural pause reaches same real matter");
    check(requests.some(r=>r.path.endsWith("/messages")&&r.body?.matterReply?.anchorTaskId===target.first&&r.body?.text==="暂停这个事项的持续改进"),"missing genuine selected matter input");
    navTab("对话").click();
    const say=async(text,expected)=>{
      const composer=await wait(()=>document.querySelector(".chat-composer textarea"),"original private chat");
      composer.value=text;composer.dispatchEvent(new Event("input",{bubbles:true}));await nextTick();
      const send=await wait(()=>document.querySelector(".chat-composer .send:not(:disabled)"),"send natural command");
      send.click();
      await wait(()=>document.body.innerText.includes(expected),"host native answer "+expected);
    };
    await say("恢复原委托","已恢复持续委托");
    await say("如果明天没有内容，停止持续跟进","没有调整持续委托");
    await say("暂停持续改进","请确认要暂停");
    const response=await nativeFetch("/api/employees/"+encodeURIComponent(target.id)+"/chat?limit=20");
    const source=(await response.json()).messages.findLast(m=>m.rsiNaturalChoice);
    const realUser=(await login.clone().json()).user;
    check(source?.rsiNaturalChoice?.owner===realUser.id,"host choice metadata not bound to current viewer: "+JSON.stringify({choice:source?.rsiNaturalChoice,viewer:realUser.id}));
    const group=await wait(()=>document.querySelector('[aria-label="选择要调整的持续委托"]'),"host exact choice card metadata "+JSON.stringify({choice:source.rsiNaturalChoice.id,owner:source.rsiNaturalChoice.owner}));
    const options=[...group.querySelectorAll("button")];check(options.length===3,"both grants and cancel must be present");
    const option=options.find(el=>el.innerText.includes("持续检查运行日志"));check(option&&!option.disabled,"the concrete second grant is selectable");
    check(group.getBoundingClientRect().right<=innerWidth+1,"selection card overflows");
    option.click();
    await wait(()=>document.body.innerText.includes("该选择已处理或失效"),"one-time choice consumes correctly");
    check(requests.filter(r=>r.path.endsWith("/rsi-control-choice")&&r.method==="POST").length===1,"actual exact confirmation not sent once");
    result.textContent="PASS";return;
  }
  if(scenario==="rsi-cadence-active-readonly"){
    await wait(()=>contents().includes("暂无已登记事项"),"shared viewer cannot see active native owner grant");
    check(!panel().querySelector('[aria-label="回复此事项"]')&&!contents().includes("调整持续跟进周期"),"owner timing reply leaked to viewer");
    result.textContent="PASS";return;
  }
  if(scenario==="rsi-cadence-active"){
    const target=fixture.nativeCadenceBots[innerWidth===1280?1280:390];
    await wait(()=>entries().some(e=>e.dataset.matterId===target.matter),"current native owner matter");await choose(target.matter);
    const input=await wait(()=>panel().querySelector('[aria-label="回复此事项"]'),"active native timing composer");
    check(input.placeholder.includes("调整周期")&&contents().includes("原委托和当前工作保持不变"),"current scope and timing-only affordance");
    check(!contents().includes("旧委托已停止"),"active timing adjustment must not offer renewal");
    const text="复扫周期改为45分钟";input.value=text;input.dispatchEvent(new Event("input",{bubbles:true}));await nextTick();
    panel().querySelector('[aria-label="发送事项回复"]').click();
    await wait(()=>contents().includes("已发送"),"actual scoped timing reply acknowledged");
    const posts=requests.filter(r=>r.body?.matterReply&&r.body.text===text);
    check(posts.length===1&&posts[0].body.matterReply.matterId===target.matter&&posts[0].body.matterReply.anchorTaskId===target.grant,"timing must use the existing owner matter, exactly one request");
    const nav=await wait(()=>navTab("意图"),"intent tab");nav.click();
    const actualIntent=await wait(()=>[...document.querySelectorAll('.bot-intentions li[data-intent-slot]')].find(r=>r.dataset.sourceTask===target.grant&&r.innerText.includes("45 分钟")),"new period published in same current intent");
    check(actualIntent.innerText.includes(target.direction)&&document.querySelectorAll('.bot-intentions li[data-intent-slot]').length===1,"original direction and current grant remain unchanged");
    result.textContent="PASS";return;
  }
  if(scenario==="rsi-native-regrant-readonly"){
    await wait(()=>contents().includes("暂无已登记事项"),"shared viewer must not see stopped native RSI owner matter",25000);
    check(!panel().querySelector('[aria-label="回复此事项"]')&&!contents().includes("重新委托此事项"),"owner renewal composer exposed");
    result.textContent="PASS";return;
  }
  if(scenario==="rsi-native-regrant"){
    await wait(()=>entries().some(e=>e.dataset.matterId===fixture.nativeRenewMatter),"native stopped owner matter");
    await choose(fixture.nativeRenewMatter);
    const input=await wait(()=>panel().querySelector('[aria-label="回复此事项"]'),"native stopped owner renewal composer");
    check(input.placeholder==="重新委托此事项…"&&contents().includes("旧委托已停止"),"renewal requires a clearly new owner direction");
    check(!requests.some(r=>r.method!=="GET"&&r.path.includes("/tasks")),"viewing must not restart the previous grant");
    geometry();result.textContent="PASS";return;
  }
  if(scenario==="rsi-readonly"){
   await wait(()=>contents().includes("暂无已登记事项"),"shared viewer must not get an RSI matter",25000);
   check(!contents().includes("持续委托成果")&&!contents().includes("调整委托请在对话中说明"),"new owner-only history leaked");
   result.textContent="PASS";return;
  }
  if(scenario==="rsi"){
   await wait(()=>entries().length,"owner grant matter unavailable",25000);check(entries().length===1,"RSI work executions exposed as individual matters");
   check(entries()[0].querySelector(".entry-preview").innerText.includes("持续委托成果")||entries()[0].querySelector(".entry-preview").innerText.includes("已发布"),"real RSI recent publication missing");
   await choose(fixture.rsiMatter);await wait(()=>panel().querySelectorAll(".feed>li[data-kind]").length===3,"the real stage and both RSI originals did not load");
   // Old grant is already stopped; its two reports remain read-only results.
   const rows=[...panel().querySelectorAll(".feed>li[data-kind]")];
   check(!contents().includes("检查样例"),"work titles/scan internals exposed");
   const step=rows.find(r=>r.innerText.includes("已核对版本清单"));
   check(step&&step.innerText.includes("本阶段已经核对六个版本。"),"actual stage artifact missing");
   step.querySelector(".milestone-link").click();await wait(()=>button(panel(),"返回时间线")&&panel().querySelector(".opened")&&contents().includes("本阶段已经核对六个版本。"),"actual stage detail not accessible");
   button(panel(),"返回时间线").click();await wait(()=>panel().querySelectorAll(".feed>li[data-kind]").length===3,"stage history lost");
   const final=[...panel().querySelectorAll(".feed>li[data-kind]")].find(r=>r.innerText.includes("持续委托成果："));
   check(final,"actual final report missing");
   final.querySelector(".milestone-link").click();await wait(()=>button(panel(),"返回时间线")&&panel().querySelector(".opened")&&contents().includes("持续委托成果："),"actual original RSI publication not accessible");
   button(panel(),"返回时间线").click();await wait(()=>panel().querySelectorAll(".feed>li[data-kind]").length===3,"two RSI publications disappeared after viewing");
   check(!panel().querySelector('[aria-label="回复此事项"]'),"RSI grant is not an ordinary DM reply authority");
   check(contents().includes("持续委托记录；调整委托请在对话中说明。")&&button(panel(),"返回对话"),"authorized RSI history lacks an accurate next-action explanation");
   check(!requests.some(r=>r.method!=="GET"&&r.path.includes("/tasks")),"reading grant history tried to run a task");
   geometry();result.textContent="PASS";return;
  }
  if(scenario==="first"){
    await wait(()=>contents().includes("暂无已登记事项"),"first empty directory",25000);
    async function change(step){check((await nativeFetch("/__matter_transition/"+step,{method:"POST"})).ok,"fixture transition failed");}
    await change("first");await wait(()=>entries().find(e=>e.textContent.includes("首个新事项")),"first matter not automatically listed after SSE");
    check(directoryVisible()&&!detailVisible(),"mobile first page must remain a directory");
    await choose(entries().find(e=>e.textContent.includes("首个新事项")).dataset.matterId);
    await wait(()=>contents().includes("最初生效目标"),"first real intent");
    await change("intent-revised");await wait(()=>contents().includes("调整后的生效目标")&&contents().includes("最初生效目标"),"effective intent history");
    const items=[...panel().querySelectorAll(".feed li")];check(items.find(i=>i.innerText.includes("当前意图")&&i.innerText.includes("调整后的生效目标")),"new intent label");
    const old=items.find(i=>i.innerText.includes("意图变更")&&i.innerText.includes("最初生效目标"));check(old,"old intent label");
    old.querySelector(".milestone-link").click();await wait(()=>contents().includes("最初生效目标")&&!!panel().querySelector(".detail-header .return-record"),"open exact prior effective intent");
    button(panel(),"返回时间线").click();await change("intent-ended");
    await wait(()=>!panel().querySelector('[data-current-intent="true"]'),"terminal task intent still visible");
    check(!contents().includes("最初生效目标")&&!contents().includes("调整后的生效目标"),"ended history leaked");geometry();result.textContent="PASS";return;
  }
  if(scenario==="directory"){
    await wait(()=>entries().length===30,"first directory page");
    const item=entries().find(e=>e.querySelector(".entry-title").textContent.includes("跨平台整合"));
    check(item,"long real matter title missing");
    check(item.querySelector(".entry-title").textContent===fixture.longTitle,"stored title was clipped");
    check(directoryVisible()&&!detailVisible(),"mobile directory only");
    check(!requests.some(r=>r.path.endsWith("/matter-feed")),"directory launched unnecessary feed");
    const label=item.querySelector(".entry-title");
    check(label.getBoundingClientRect().height>35,"long stored title did not wrap");
    geometry();result.textContent="PASS";return;
  }
  if(scenario==="pages"){
    await wait(()=>entries().length===30,"first directory page",25000);
    const original=new Set(entries().map(x=>x.dataset.matterId));
    button(panel(),"更多事项").click();await wait(()=>entries().length===31,"second directory page");
    const tail=entries().find(x=>!original.has(x.dataset.matterId));check(tail,"missing last directory entry");
    const id=tail.dataset.matterId;await choose(id);await wait(()=>contents().includes("暂无已发布的产物"),"selected old matter");
    holdNext=true;panel().querySelector('[aria-label="刷新事项"]').click();await wait(()=>held,"refresh reached exact chosen matter");
    check(selectedEntry()?.dataset.matterId===id,"refresh replaced selected older matter");
    check(entries().length===31,"selected older matter not retained");release();
    await wait(()=>contents().includes("暂无已发布的产物"),"selected matter settled");
    check(selectedEntry()?.dataset.matterId===id,"late refresh changed chosen matter");geometry();result.textContent="PASS";return;
  }
  await wait(()=>entries().length,"real App did not load matters",25000);
  if(panel().dataset.wide!=="true"){
   check(directoryVisible()&&!detailVisible(),"a compact matter pane must show the directory before selection");
   check(!requests.some(r=>r.path.endsWith("/matter-feed")),"mobile directory initiated an unselected feed read");
   geometry();
  }else{
   await wait(()=>directoryVisible()&&detailVisible(),"desktop directory and detail");
   const a=panel().querySelector(".matter-directory").getBoundingClientRect(),b=panel().querySelector(".matter-detail").getBoundingClientRect();
   check(a.right<=b.left&&Math.abs(a.top-b.top)<10,"desktop isn't two columns");
  }
  await choose(fixture.matterId);await wait(()=>contents().includes("模型使用指南")&&contents().includes("官网套餐清单"),"cross-execution publications");
  check(panel().querySelector(".matter-heading h2").textContent.includes("核对平台套餐与模型额度"),"matter title missing");
  check(panel().querySelector(".matter-heading .matter-status").textContent==="正在推进","active child must determine matter status even when original is terminal");
  check(panel().querySelector(".feed .recent-result")&&contents().includes("进展"),"meaningful publication is not prominent");
  check(!button(panel(),"意图")&&!button(panel(),"产物与结论"),"separate lanes still require user to switch");
  check(requests.some(r=>r.path.endsWith("/matter-feed")&&r.query.includes("lane=timeline")),"no single server chronology");
  if(innerWidth<=760)check(!directoryVisible(),"mobile detail must not be squeezed by directory");
  check(navTab("事项")?.getAttribute("aria-current")==="page","matter tab not selected");
  check(!/对应执行|阶段记录|任务创建|未完结任务|早期执行 [0-9]/.test(contents()),"execution-management noise");
  check(!navTab("任务"),"duplicate public Tasks entry");
  const legacy=entries().find(x=>x.querySelector(".entry-title").textContent==="历史独立记录");
  check(legacy&&legacy.dataset.matterId!==fixture.legacyId,"genuine old source missing from single directory");check(legacy.querySelector(".item-tag")?.innerText==="#原始调研","history root tag was lost");
  if(scenario==="owner"||scenario==="history"){
    await choose(legacy.dataset.matterId);
    async function originals(){
      if(!button(panel(),"查看原任务")){
       const options=await wait(()=>panel().querySelector('[aria-label="事项菜单"]'),"matter options");
       options.click();(await wait(()=>button(panel(),"历史原件"),"historical originals entry")).click();
      }
      await wait(()=>button(panel(),"查看原任务"),"historical original missing");
      return [...panel().querySelectorAll(".archive li")].find(e=>e.textContent.includes("历史独立记录"));
    }
    const id=legacy.dataset.matterId;
    for(let repeat=0;repeat<(innerWidth===320&&scenario==="owner"?3:1);repeat++){
      const row=await originals();check(row,"exact old root missing from original records");
      button(row,"查看原任务").click();await wait(()=>location.pathname.endsWith("/tasks/"+fixture.legacyId),"old link must open the exact original");
      navTab("事项").click();await wait(()=>selectedEntry()?.dataset.matterId===id,"return from historical original keeps the same matter "+repeat);
    }
    await wait(()=>contents().includes(fixture.legacyGoal),"historical current intent disappeared");
    await wait(()=>panel().querySelector('[data-kind="archive_report"]')&&panel().querySelectorAll('[data-kind="history_edge"]').length===2,"original continuations and archived report missing from main rail");
    const historicalRows=()=>[...panel().querySelectorAll(".feed li[data-kind]")];
    const steps=historicalRows().filter(e=>e.dataset.kind==="history_edge");
    check(steps[1].innerText.includes("继续处理：关联旧记录")&&steps[1].innerText.includes("基于：历史独立记录"),"first historical edge lost its actual source");
    check(steps[0].innerText.includes("重新处理：历史重新核对")&&steps[0].innerText.includes("基于：关联旧记录"),"retry lost its actual parent");
    const originalReport=historicalRows().find(e=>e.dataset.kind==="archive_report");check(originalReport.querySelector(".item-tag")?.innerText==="#历史资料","historical report source tag was lost");check(originalReport.innerText.includes("原始价格报告")&&originalReport.innerText.includes("基于：关联旧记录")&&!originalReport.innerText.includes("已发布"),"archive was not clearly distinguished from new publication");
    originalReport.querySelector(".milestone-link").click();await wait(()=>panel().querySelector(".opened")&&contents().includes("归档新版：十一元。"),"exact archived V2 body lost");
    button(panel(),"上一版").click();await wait(()=>contents().includes("归档初版：十二元。")&&!contents().includes("归档新版：十一元。"),"exact archived V1 body lost");
    const attachment=[...panel().querySelectorAll(".opened a")].find(e=>e.textContent.includes("历史来源.txt"));
    check(attachment&&attachment.href.includes(fixture.legacyV1)&&attachment.href.includes(fixture.legacyReport),"archived V1 attachment does not bind the original");
    button(panel(),"返回时间线").click();await wait(()=>historicalRows().some(e=>e.dataset.kind==="archive_report"),"return from historical report lost rail");
    if(scenario==="history"){geometry();result.textContent="PASS";return;}
    if(innerWidth===320){
      check(id.startsWith("old."),"fixture must begin as an old display identity");
      check((await nativeFetch("/__matter_transition/legacy-materialized",{method:"POST"})).ok,"real legacy first write failed");
      await wait(()=>selectedEntry()?.dataset.matterId.startsWith("mt")&&selectedEntry()?.querySelector(".entry-title").textContent==="历史独立记录"&&contents().includes(fixture.legacyGoal),"selected old matter did not follow real canonical ID through SSE");
      check([...panel().querySelectorAll(".feed li")].filter(e=>e.textContent.includes(fixture.legacyGoal)).length===1,"materialization duplicated current intent");
      await wait(()=>panel().querySelectorAll('[data-kind="history_edge"]').length===2&&panel().querySelectorAll('[data-kind="archive_report"]').length===1,"old-to-native materialization lost or duplicated original milestone");
    }
    await choose(fixture.matterId);await wait(()=>contents().includes("官网套餐清单"),"modern timeline did not recover");
  }
  const li=[...panel().querySelectorAll(".feed li")].find(i=>i.textContent.includes("官网套餐清单"));
  check([...panel().querySelectorAll(".feed li")].filter(i=>i.textContent.includes("官网套餐清单")).length===1,"family not folded");
  check(!li.textContent.includes("初版：套餐年付四十八元。")&&li.textContent.includes("修订版：套餐年付四十二元。")&&!li.querySelector(".revision-change"),"default feed must not duplicate the older report body");
  const clarification="请核对最新官网年付价，不要使用旧缓存。";
  if(scenario==="owner"){
   const row=[...panel().querySelectorAll(".feed li")].find(i=>i.textContent.includes(clarification));
   check(row&&row.textContent.includes("你补充了要求"),"genuine intervening user clarification lost at completion");
   check([...panel().querySelectorAll(".feed li")].indexOf(li)<[...panel().querySelectorAll(".feed li")].indexOf(row),"newest-first chronology reversed");
  }else if(scenario==="readonly"||scenario==="revoke")check(!contents().includes(clarification),"another actor's private input leaked");
  li.querySelector(".milestone-link").click();await wait(()=>contents().includes("修订版：套餐年付四十二元。")&&!!panel().querySelector(".detail-header .return-record"),"exact current source");
  button(panel(),"上一版").click();await wait(()=>contents().includes("初版：套餐年付四十八元。")&&!contents().includes("修订版：套餐年付四十二元。"),"exact previous revision");
  button(panel(),"返回时间线").click();await nextTick();
  const folded=[...panel().querySelectorAll(".feed li")].find(i=>i.textContent.includes("官网套餐清单"));
  check(folded&&!folded.innerText.includes("初版：套餐年付四十八元。"),"older source only available through exact detail");
  const twins=()=>[...panel().querySelectorAll(".feed li")].filter(i=>i.textContent.includes("结论：官网年付为四十二元。"));
  check(twins().length===2,"two separately published same-matter conclusions required");
  const proofCalls=()=>requests.filter(r=>r.path.endsWith("/proof")).length;
  const start=proofCalls();
  // Newest comes first; the later identical-sentence report is unsupported. Open each exact detail.
  check(!button(twins()[0],"结论依据"),"proof button must not clutter normal timeline");
  twins()[0].querySelector(".milestone-link").click();await wait(()=>contents().includes("本版没有可直接对应这句话的依据。"),"unsupported sibling borrowed older evidence");
  check(!button(panel(),"结论依据")&&proofCalls()===start,"missing source searched other reports");
  button(panel(),"返回时间线").click();await nextTick();
  twins()[1].querySelector(".milestone-link").click();await wait(()=>button(panel(),"结论依据"),"exact supported summary lacks evidence action");button(panel(),"结论依据").click();await wait(()=>panel().querySelector("dialog[open]"),"original version did not open exact original note");
  if(scenario==="readonly"||scenario==="revoke"){
   await wait(()=>contents().includes("当前无权查看")||contents().includes("没有可显示"),"shared excerpt requires existing underlying ACL");
   check(!contents().includes("Current annual price: 42 CNY."),"creator-only excerpt leaked");
  }else await wait(()=>contents().includes("Current annual price: 42 CNY."),"exact original excerpt not delivered");
  check(proofCalls()===start+1,"expected only one source read for one clicked bound conclusion");
  if(scenario==="source"){geometry();result.textContent="PASS";return;}
  button(panel(),"关闭").click();await nextTick();await wait(()=>contents().includes("交付正文：年付四十二元，月付五元。"),"exact frozen report body");button(panel(),"返回时间线").click();await nextTick();
  if(scenario==="readonly"||scenario==="revoke"){check(!contents().includes(fixture.privateMarker)&&!contents().includes(fixture.pendingQuestion),"private outcome leaked");}
  else check(contents().includes(fixture.pendingQuestion),"actual pending decision missing");
  await wait(()=>contents().includes(fixture.currentGoal),"current intent");
  check(![...panel().querySelectorAll('[data-current-intent="true"]')].some(r=>r.innerText.includes(fixture.rootGoal)||r.innerText.includes(fixture.oldGoal)),"terminal or superseded intent exposed as current");geometry();
  check(contents().includes(fixture.mixedGoal),"active historical continuation missing from the same matter");
  const mixedCards=[...panel().querySelectorAll(".feed li")].filter(e=>e.textContent.includes(fixture.mixedGoal));check(mixedCards.length===1,"duplicated projected current intent");
  mixedCards[0].querySelector(".milestone-link").click();await wait(()=>contents().includes(fixture.mixedGoal)&&!!panel().querySelector(".detail-header .return-record"),"exact original intent");
  button(panel(),"返回时间线").click();await nextTick();
  if(scenario==="owner"&&innerWidth===320){
    const revise=async step=>check((await nativeFetch("/__matter_transition/"+step,{method:"POST"})).ok,"fixture projected intent transition failed");
    await revise("mixed-revised");
    await wait(()=>contents().includes(fixture.mixedUpdated)&&!contents().includes(fixture.mixedGoal),"updated projected intent did not follow real SSE");
    await revise("mixed-original");
    await wait(()=>contents().includes(fixture.mixedGoal)&&!contents().includes(fixture.mixedUpdated),"prior synthetic case did not reset");
    await revise("live-publication");
    await wait(()=>selectedEntry()?.dataset.matterId===fixture.matterId&&contents().includes("新到的补充资料")&&contents().includes("官网套餐清单"),"live sibling publication missing from selected timeline");
    check([...panel().querySelectorAll(".feed li")].filter(c=>c.textContent.includes("新到的补充资料")).length===1,"live publication duplicated");
  }
  if(scenario==="readonly"||scenario==="revoke")check(!contents().includes(fixture.privateMarker),"private intent leaked");
  if(scenario==="readonly")check(!panel().querySelector('[aria-label="回复此事项"]'),"readonly displayed a sending control");
  if(scenario==="lifecycle"){
    const change=async step=>check((await nativeFetch("/__matter_transition/"+step,{method:"POST"})).ok,"fixture lifecycle failed");
    holdNext=true;panel().querySelector('[aria-label="刷新事项"]').click();await wait(()=>held,"held live read");
    await change("anchor");await change("remaining");await wait(()=>!panel().querySelector('[data-current-intent="true"]'),"terminal intent not cleared");
    await wait(()=>panel().querySelector(".matter-heading .matter-status")?.textContent==="当前未运行","matter state didn't settle with actual terminal transitions");
    release();await new Promise(r=>setTimeout(r,100));check(![...panel().querySelectorAll('[data-current-intent="true"]')].some(r=>r.innerText.includes(fixture.currentGoal)),"stale response revived old current intent");
    await wait(()=>contents().includes("官网套餐清单")&&contents().includes("模型使用指南"),"archived results vanished");
    await change("again");await wait(()=>contents().includes("新一轮当前要求"),"new intent not restored");
  }else if(scenario==="revoke"){
    const revoked=await nativeFetch("/__matter_fixture_revoke",{method:"POST"});check(revoked.ok,"fixture revoke failed "+revoked.status+" "+(revoked.ok?"":await revoked.text()));
    const denied=await nativeFetch("/api/employees/"+fixture.botId+"/tasks/"+fixture.currentTask+"/matter-feed");check(denied.status===404||denied.status===403,"revoked holder can read");
    await wait(()=>!document.body.innerText.includes(fixture.currentGoal),"stale revoked UI");
  }else{
    await choose(fixture.otherActiveMatter);await wait(()=>!panel().querySelector('[data-current-intent="true"]'),"invalid last intent revived");
    await choose(fixture.matterId);await wait(()=>contents().includes(fixture.currentGoal),"same-title matters crossed");
    await wait(()=>contents().includes("官网套餐清单"),"missing publications");geometry();
  }
  check(!requests.some(r=>r.method!=="GET"&&(/\/tasks(?:\/|$)/.test(r.path)||r.path.endsWith("/control"))),"timeline mutated a task");
  check(!errors.length,"uncaught application errors");
  if(scenario==="owner"){
   const revisions=[...panel().querySelectorAll(".feed li")].find(i=>i.textContent.includes("官网套餐清单"));
   revisions?.scrollIntoView({block:"center"});await nextTick();await new Promise(r=>requestAnimationFrame(()=>r()));
  }
  result.textContent="PASS";
 }catch(e){result.textContent=e.stack||String(e);}
 finally{
  // Retain rendered state for screenshot, except after error. Browser teardown
  // closes all local realtime connections and leaves no background work.
  if(result.textContent!=="PASS"&&!result.textContent.startsWith("PASS_HEADER "))app?.unmount();
 }
})();
