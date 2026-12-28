import { createVaporApp,nextTick } from "vue";
import App from "/web/src/App.vue";
import "/web/src/style.css";
const fixture=window.__auxFixture,result=document.getElementById("result"),scenario=new URL(location.href).searchParams.get("scenario"),errors=[];
const $=s=>document.querySelector(s),visible=e=>!!e?.getClientRects().length;
window.addEventListener("error",e=>errors.push(e.message));
window.addEventListener("unhandledrejection",e=>errors.push(String(e.reason)));
const check=(ok,m)=>{if(!ok)throw Error(m)};
async function wait(fn,m,ms=12000){const end=Date.now()+ms;do{await nextTick();const value=await fn();if(value)return value;await new Promise(r=>setTimeout(r,30));}while(Date.now()<end);throw Error(m);}
const nav=name=>[...document.querySelectorAll(".employee-tabs button")].find(b=>b.querySelector(".tab-name")?.textContent.trim()===name&&visible(b));
async function tab(name){
 let button=nav(name);
 if(!button){const more=$('.employee-tabs [aria-label="更多工作区"]')||$('.employee-tabs button[aria-label*="更多"]')||$('.employee-header button[aria-label*="更多"]');check(more,"mobile more missing");more.click();button=await wait(()=>[...document.querySelectorAll("dialog[open] button")].find(e=>e.innerText.trim().startsWith(name)&&visible(e)),"open more and find "+name);}
 button.click();await wait(()=>location.pathname.endsWith("/"+({对话:"chat",事项:"intent",产物:"artifacts",意图:"intentions",日程表:"schedule",浏览器:"browser",记忆:"memories"}[name]))||name==="对话"&&location.pathname.endsWith(fixture.bot),"navigate "+name);
}
function geometry(elem,name){check(elem&&elem.getBoundingClientRect().left>=-1&&elem.getBoundingClientRect().right<=innerWidth+1&&elem.scrollWidth<=elem.clientWidth+2,name+" overflows "+elem?.scrollWidth+"/"+elem?.clientWidth);}
const receipt=()=>fetch("/__aux_receipt").then(r=>r.json());
(async()=>{try{
 const login=await fetch("/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username:scenario==="viewer"?"aux-viewer":"aux-owner",password:fixture.password})});
 check(login.ok,"synthetic login failed");
 history.replaceState(null,"","/employees/"+fixture.bot+"/"+(scenario==="viewer"?"intent":"chat"));
 createVaporApp(App).mount("#app");
 await wait(()=>$(".employee-header")?.innerText.includes("辅助面板测试"),"actual bot header");
 if(scenario==="viewer"){
  await wait(()=>nav("事项"),"read-only workspace");
  check(!nav("日程表")&&!nav("浏览器")&&!nav("记忆")&&!visible($(".chat-composer"))&&!$(".workspace-split-divider"),"read-only viewer gained auxiliary tool or chat");
  result.textContent="PASS";return;
 }
 const desktop=innerWidth>=1280,header=$(".employee-header"),chat=await wait(()=>$(".employee-chat-layout"),"actual chat"),composer=await wait(()=>chat.querySelector(".chat-composer textarea"),"actual composer"),scroller=chat.querySelector(".chat-scroll");
 await wait(()=>scroller.scrollHeight>scroller.clientHeight+500,"actual historical conversation");
 const draft="右侧工具切换不丢失的未发送草稿";
 composer.value=draft;composer.dispatchEvent(new Event("input",{bubbles:true}));composer.focus();
 scroller.scrollTop=Math.round((scroller.scrollHeight-scroller.clientHeight)*.42);await new Promise(r=>setTimeout(r,120));const savedTop=scroller.scrollTop;
 const anchor=()=>[...scroller.querySelectorAll("[data-message-seq]")].find(e=>e.getBoundingClientRect().bottom>scroller.getBoundingClientRect().top+4&&e.getBoundingClientRect().top<scroller.getBoundingClientRect().bottom)?.dataset.messageSeq;
 const originalAnchor=anchor();check(savedTop>100&&originalAnchor,"nonzero chat reading position");
 const surface=$(".employee-conversation-surface"),panel=$(".employee-workspace-panel");
 const original=()=>check($(".employee-chat-layout")===chat&&chat.querySelector(".chat-composer textarea")===composer&&composer.value===draft&&$(".employee-header")===header,"original chat/header or draft replaced");
 const split=()=>{
  original();check(visible(chat)===desktop,"desktop chat must stay visible; phone must be single-pane");
  if(desktop){check($(".desktop-workspace-split")&&chat.getBoundingClientRect().width>=410&&panel.getBoundingClientRect().width>=425&&chat.getBoundingClientRect().right<=panel.getBoundingClientRect().left+1,"actual two-pane geometry");}
  else check(!$(".workspace-split-divider")&&!$(".auxiliary-panel-heading"),"phone should not retain split chrome");
  geometry(panel,"right panel");
 };
 await tab("日程表");const calendar=await wait(()=>$( ".schedule-layout"),"actual schedule component");split();
 if(desktop){const expected=Math.min(surface.clientWidth-420-8,Math.max(430,(surface.clientWidth-8)*(Math.sqrt(5)-1)/2));check(Math.abs(panel.getBoundingClientRect().width-expected)<4,"golden ratio initial");}
 const date=await wait(()=>calendar.querySelector(`.day-cell[data-date="${fixture.date}"]`),"actual scheduled date");
 date.click();await wait(()=>calendar.innerText.includes("真实定时检查"),"actual persisted schedule");
 let customWidth=panel.getBoundingClientRect().width;
 if(desktop){
  const sep=$(".workspace-split-divider");sep.focus();result.textContent="press-key:Home:aux-schedule";
  await wait(()=>Math.abs(panel.getBoundingClientRect().width-430)<3,"physical keyboard minimum pane width");result.textContent="pending";customWidth=panel.getBoundingClientRect().width;
  check(getComputedStyle(calendar).display==="block","calendar not adapted to narrow pane");geometry(calendar,"calendar");
 }
 await tab("浏览器");const browser=await wait(()=>$(".browser-view"),"actual browser component");
 await wait(()=>browser.innerText.includes("受控浏览器页面"),"actual authorized browser tab");
 await wait(()=>browser.querySelector(".browser-image img")?.naturalWidth>0,"actual first controlled CDP frame");
 const opened=await wait(async()=>{const r=await receipt();return r.sessions===1&&r.tickets>0?r:null;},"actual BrowserLive SSE connected");split();
 const sessionTickets=opened.tickets;
 check(opened.profiles.length===1,"browser scope switched");
 if(desktop){
  const sep=$(".workspace-split-divider");sep.focus();result.textContent="press-key:End:aux-browser";
  await wait(()=>panel.clientWidth>customWidth+30,"physical keyboard wider pane");result.textContent="pending";
  await new Promise(r=>setTimeout(r,150));check($(".browser-view")===browser&&(await receipt()).tickets===sessionTickets&&(await receipt()).sessions===1,"resize reopens browser resources");
  sep.focus();result.textContent="press-key:Home:aux-browser";
  await wait(()=>Math.abs(panel.clientWidth-430)<3,"physical keyboard minimum browser pane");result.textContent="pending";
  check($(".browser-view")===browser&&(await receipt()).tickets===sessionTickets,"narrow browser remount");geometry(browser,"browser");
 }
 await tab("记忆");const memory=await wait(()=>$(".employee-memory-pane .section-inner"),"actual memory component");
 await wait(()=>memory.innerText.includes("真实辅助面板记忆"),"actual persisted memory");split();
 await wait(async()=>{const r=await receipt();return r.sessions===0&&r.stops===0;},"browser live stream released; underlying browser preserved");
 const memoryDraft=memory.querySelector('[aria-label="记忆主张"]');memoryDraft.value="记忆本地未提交草稿";memoryDraft.dispatchEvent(new Event("input",{bubbles:true}));geometry(memory,"memory");
 await tab("日程表");await wait(()=>visible(calendar)&&calendar.innerText.includes("真实定时检查"),"calendar date selection retained");
 await tab("记忆");await wait(()=>visible(memory)&&memoryDraft.value==="记忆本地未提交草稿","original memory draft retained");split();
 if(desktop){check(Math.abs(panel.clientWidth-customWidth)<3,"same shared custom width across tools");$(".auxiliary-panel-heading button").click();}
 else await tab("对话");
 await wait(()=>visible(chat)&&!visible(panel)&&composer.value===draft,"close returns original chat");
 await wait(()=>scroller.scrollTop>100&&anchor()===originalAnchor,"original historical anchor restored");
 original();
 // The same right pane still accepts original matter tabs after auxiliary use.
 await tab("事项");await wait(()=>visible($(".matter-workspace")),"original matter tab");original();
 await tab("记忆");await wait(()=>visible(memory)&&memoryDraft.value==="记忆本地未提交草稿","auxiliary draft still retained after original matter tab");
 if(scenario==="schedule-shot"){await tab("日程表");await wait(()=>visible(calendar)&&calendar.innerText.includes("真实定时检查"),"calendar screenshot");}
 if(scenario==="browser-shot"){await tab("浏览器");await wait(()=>$(".browser-view .browser-image img")?.naturalWidth>0,"browser screenshot");}
 result.textContent="PASS";
}catch(e){result.textContent="FAIL: "+e.message+"; errors="+errors.join(";")+"; "+document.body.innerText.slice(0,800);}})();
