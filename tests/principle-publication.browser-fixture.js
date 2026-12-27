// Private, local account fixture. Every click goes through the actual Vue editor and authenticated API.
import { createApp,h,nextTick,vaporInteropPlugin } from "vue";
import Settings from "/web/src/WorkPrinciplesSettings.vue";
import "/web/src/style.css";
const result=document.querySelector("#result"), root=document.querySelector("#app"), width=innerWidth;
const check=(v,why)=>{if(!v)throw Error(why);};
const settle=async()=>{await nextTick();await new Promise(r=>setTimeout(r,30));};
const button=(label,el=root)=>[...el.querySelectorAll("button")].find(b=>b.textContent.trim()===label);
const wait=async(fn,label)=>{for(let i=0;i<125;i++){const v=fn();if(v)return v;await settle();}throw Error(label+"; "+root.textContent.slice(-350));};
const click=async(label,el=root)=>{const b=await wait(()=>button(label,el),label);check(!b.disabled,label+" unexpectedly disabled");b.click();await settle();};
let csrf,app,expectedConflict=false,seenConflict=false;
async function api(path,method="GET",data) {
  const r=await fetch("/api"+path,{method,credentials:"same-origin",headers:{"Content-Type":"application/json","X-CSRF-Token":csrf||""},...(data===undefined?{}:{body:JSON.stringify(data)})});
  const j=await r.json();if(!r.ok) throw Object.assign(Error(j.statusMessage||j.message||"HTTP "+r.status),{status:r.status});return j;
}
async function mount(){
  app=createApp({render:()=>h(Settings,{api,onError:m=>{
    if(expectedConflict && m.includes("发布状态已更新")) {seenConflict=true;return;}
    result.textContent="FAIL "+m;
  }})}).use(vaporInteropPlugin);
  app.config.errorHandler=e=>{result.textContent="FAIL "+e;};app.mount(root);await wait(()=>button("团队发布"),"settings");
}
async function login(name){
  if(app){app.unmount();app=undefined;await api("/auth/logout","POST",{});}
  csrf=(await api("/auth/login","POST",{username:name,password:"example-only-fixture-password"})).csrfToken;
  await mount();
}
const secondTab=new URL(location.href).searchParams.has("second");
if(secondTab){
  // A real second browsing context shares the login session but loads publication status once.
  addEventListener("message",async e=>{
    if(e.origin!==location.origin || e.source!==window.opener || e.data?.kind!=="fixture-start")return;
    csrf=e.data.csrf;await mount();result.textContent="READY";
  },{once:true});
  window.opener.postMessage({kind:"fixture-ready"},location.origin);
}else{
try{
  const writer="writer-"+width,reader="reader-"+width;
  await login(writer);
  await click("版本历史 · v2");await click("使用 v1");
  await wait(()=>button("版本历史 · v1"),"rollback");

  // Two actual browser top-level documents take independent unpublished previews.
  let popupReady=false;
  const onReady=e=>{if(e.origin===location.origin && e.source===tab && e.data?.kind==="fixture-ready")popupReady=true;};
  addEventListener("message",onReady);
  const tab=window.open("/fixture?second=1","_blank");
  check(tab,"second browser tab could not be opened");
  await wait(()=>popupReady,"second tab loaded");
  removeEventListener("message",onReady);
  tab.postMessage({kind:"fixture-start",csrf},location.origin);
  await wait(()=>tab.document.querySelector("#result")?.textContent==="READY","second tab independently loaded settings");
  check(tab!==window && tab.top===tab && tab.opener===window && tab.document!==document,
    "B must be a genuine distinct top-level tab sharing A's login session");
  const secondRoot=tab.document.querySelector("#app");
  await click("预览并发布");check(root.textContent.includes("本 Vega 实例所有已登录成员"),"audience");
  check(root.querySelector(".wp-confirm").textContent.includes("approved-active-"+width),"active revision preview");
  await click("预览并发布",secondRoot);
  await click("确认发布当前版本",secondRoot);
  await wait(()=>secondRoot.textContent.includes("当前已发布 1 条"),"B publishes");
  const snapshot=(await api("/me/work-principles")).publication;
  await click("撤下发布",secondRoot);
  await wait(()=>secondRoot.textContent.includes("尚未发布"),"B withdraws");
  check((await api("/me/work-principles/team")).releases.every(r=>r.id!==snapshot.current.id),"B snapshot revoked");
  expectedConflict=true;
  await click("确认发布当前版本");
  await wait(()=>seenConflict,"A old preview must report conflict");
  check(!root.querySelector(".wp-confirm") && button("预览并发布").disabled,"A cannot retry using stale content");
  check((await api("/me/work-principles")).publication.current===null,"A leaves withdrawn status untouched");
  expectedConflict=false;tab.close();
  await click("重新加载发布状态");await wait(()=>!button("预览并发布").disabled,"A fresh reload permits new explicit release");
  await click("预览并发布");await click("确认发布当前版本");await wait(()=>root.textContent.includes("当前已发布 1 条"),"publish");
  await login(reader);check(!button("预览并发布"),"viewer cannot publish");
  await click("团队发布");
  const own=await wait(()=>[...root.querySelectorAll("article")].find(e=>e.textContent.includes(writer)),"writer listing");
  await click("查看 1 条",own);
  const pack=await wait(()=>root.querySelector(".wp-confirm"),"frozen publication");
  check(!pack.textContent.includes("old-private"),"private inactive revision");
  await click("一键导入为我的原则",pack);await wait(()=>root.querySelector(".rule-summary"),"imported");
  const summary=root.querySelector(".rule-summary");if(summary.getAttribute("aria-expanded")!=="true") {summary.click();await settle();}
  await click("版本历史 · v1");const importedHistory=await wait(()=>root.querySelector('[aria-label="版本历史"]'),"recipient history loaded");check(importedHistory.querySelectorAll("article").length===1,"recipient history");
  check(root.scrollWidth<=root.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1,"viewport overflow "+[root.scrollWidth,root.clientWidth,innerWidth,...[...root.querySelectorAll("*")].filter(n=>n.getBoundingClientRect().right>innerWidth+1).slice(0,7).map(n=>n.tagName+"."+n.className+":"+Math.round(n.getBoundingClientRect().right))].join(" "));
  await click("团队发布");await click("查看 1 条",await wait(()=>[...root.querySelectorAll("article")].find(e=>e.textContent.includes(writer)),"listing again"));
  await click("一键导入为我的原则");await wait(()=>root.querySelector(".rule-summary"),"repeat import");
  check(root.querySelectorAll(".rule-summary").length===1,"duplicates");
  result.textContent="PASS";
}catch(e){result.textContent=e.stack||String(e);}
}
