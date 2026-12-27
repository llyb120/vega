import {createVaporApp,nextTick} from "vue";
import App from "/web/src/App.vue";
import "/web/src/style.css";

const fixture=window.__matterFixture,result=document.getElementById("result"),params=new URL(location.href).searchParams;
const scenario=params.get("scenario")||"owner",nativeFetch=window.fetch.bind(window);
const requests=[],errors=[];
let app, holdNext=false, held=false, release;
function check(ok,label){if(!ok)throw Error(label+"; "+(document.body.innerText||"").slice(0,900)+"; "+errors.join(";"))}
async function wait(fn,label,ms=12000){
 const end=Date.now()+ms;
 do{await nextTick();const value=fn();if(value)return value;await new Promise(r=>setTimeout(r,30))}while(Date.now()<end);
 throw Error(label+"; "+(document.body.innerText||"").slice(0,1000)+"; requests="+JSON.stringify(requests.slice(-8)));
}
const panel=()=>document.querySelector(".matter-workspace"),contents=()=>panel()?.innerText||"";
const navTab=text=>[...document.querySelectorAll(".employee-tabs button")].find(e=>e.querySelector(".tab-name")?.textContent.trim()===text&&e.getClientRects().length);
const selector=()=>panel()?.querySelector("select"),button=(where,title)=>[...(where?.querySelectorAll("button")||[])].find(b=>b.textContent.trim()===title);
function geometry(){const p=panel(),b=p.getBoundingClientRect();check(p.scrollWidth<=p.clientWidth+1&&b.left>=-1&&b.right<=innerWidth+1,"workspace overflows");
 for(const item of p.querySelectorAll("li,article,.choose"))check(item.scrollWidth<=item.clientWidth+1,"clipped content");}
async function choose(id){if(selector().value!==id){selector().value=id;selector().dispatchEvent(new Event("change",{bubbles:true}));await nextTick();}}
(async()=>{
 try{
  const username=scenario==="readonly"?"matter-viewer":scenario==="revoke"?"matter-member":"matter-owner";
  // Real local synthetic account: native browser cookie/CSRF login,
  // no mocked application API, no paid provider or actual user data.
  const login=await nativeFetch("/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username,password:fixture.password})});
  check(login.ok,"synthetic login failed");
  const selectedBot=scenario==="first"?fixture.emptyBot:scenario==="pages"?fixture.pagedBot:fixture.botId;
  history.replaceState(null,"","/employees/"+encodeURIComponent(selectedBot)+"/intent");
  window.fetch=async(url,init={})=>{
   const u=new URL(url,location.href), method=String(init.method||"GET").toUpperCase();
   if(u.pathname.startsWith("/api/"))requests.push({path:u.pathname,query:u.search,method});
   if(holdNext&&u.pathname.endsWith("/matter-feed")){
    holdNext=false;
    // Capture an authentic earlier response. Ignore client cancellation in this
    // one transport operation to test the component generation guard as well.
    const res=await nativeFetch(url,{...init,signal:undefined});const bytes=await res.arrayBuffer();
    held=true;await new Promise(r=>release=r);
    return new Response(bytes,{status:res.status,headers:res.headers});
   }
   return nativeFetch(url,init);
  };
  app=createVaporApp(App);app.config.errorHandler=e=>errors.push(String(e));app.mount("#app");
  if(scenario==="first"){
    await wait(()=>contents().includes("暂无已登记事项"),"first empty directory",25000);
    async function change(step){check((await nativeFetch("/__matter_transition/"+step,{method:"POST"})).ok,"fixture transition failed");}
    await change("first");await wait(()=>selector()?.textContent.includes("首个新事项"),"first matter not automatically loaded after SSE");
    button(panel(),"意图").click();await wait(()=>contents().includes("最初生效目标"),"first real intent");
    await change("intent-revised");await wait(()=>contents().includes("调整后的生效目标")&&contents().includes("最初生效目标"),"effective intent history");
    const items=[...panel().querySelectorAll("li")];check(items.find(i=>i.innerText.includes("当前意图")&&i.innerText.includes("调整后的生效目标")),"new intent label");
    const old=items.find(i=>i.innerText.includes("意图变更")&&i.innerText.includes("最初生效目标"));check(old,"old intent label");
    button(old,"查看意图").click();await wait(()=>contents().includes("最初生效目标")&&contents().includes("返回时间线"),"open exact prior effective intent");
    button(panel(),"返回时间线").click();await change("intent-ended");
    await wait(()=>contents().includes("当前没有已记录的进行中意图"),"terminal task intent still visible");
    check(!contents().includes("最初生效目标")&&!contents().includes("调整后的生效目标"),"ended history leaked");geometry();result.textContent="PASS";return;
  }
  if(scenario==="pages"){
    await wait(()=>selector()?.options.length===30,"first directory page",25000);
    const original=new Set([...selector().options].map(x=>x.value));
    button(panel(),"更多事项").click();await wait(()=>selector()?.options.length===31,"second directory page");
    const tail=[...selector().options].find(x=>!original.has(x.value));check(tail,"missing last directory entry");
    const id=tail.value;await choose(id);await wait(()=>contents().includes("还没有已登记的产物"),"selected old matter");
    holdNext=true;panel().querySelector('[aria-label="刷新事项"]').click();await wait(()=>held,"refresh reached exact chosen matter");
    check(selector().value===id,"refresh replaced selected older matter");
    check(selector().options.length===31,"selected older matter not retained");release();
    await wait(()=>contents().includes("还没有已登记的产物"),"selected matter settled");
    check(selector().value===id,"late refresh changed chosen matter");geometry();result.textContent="PASS";return;
  }
  await wait(()=>selector()?.options?.length,"real App did not load matters",25000);
  await choose(fixture.matterId);await wait(()=>contents().includes("模型使用指南")&&contents().includes("官网套餐清单"),"cross-execution publications");
  check(navTab("事项")?.getAttribute("aria-current")==="page","matter tab not selected");
  check(!/对应执行|阶段记录|任务创建|未完结任务|最新进展/.test(contents()),"execution-management noise");
  check(![...selector().options].some(x=>x.value===fixture.legacyId),"legacy record was guessed");
  const li=[...panel().querySelectorAll("li")].find(i=>i.textContent.includes("官网套餐清单"));
  check([...panel().querySelectorAll("li")].filter(i=>i.textContent.includes("官网套餐清单")).length===1,"family not folded");
  button(li,"查看原文").click();await wait(()=>contents().includes("修订版：套餐年付四十二元。"),"exact current source");
  button(panel(),"上一版").click();await wait(()=>contents().includes("初版：套餐年付四十八元。")&&!contents().includes("修订版：套餐年付四十二元。"),"exact previous revision");
  button(panel(),"返回时间线").click();await nextTick();
  const twins=()=>[...panel().querySelectorAll("li")].filter(i=>i.textContent.includes("结论：官网年付为四十二元。"));
  check(twins().length===2,"two separately published same-matter conclusions required");
  const proofCalls=()=>requests.filter(r=>r.path.endsWith("/proof")).length;
  const start=proofCalls();
  check(!button(twins()[0],"结论依据")&&twins()[0].textContent.includes("本版没有可直接对应这句话的依据。"),"unsupported sibling borrowed older evidence or requires an empty click");
  check(proofCalls()===start,"missing source searched other reports");
  button(twins()[1],"结论依据").click();await wait(()=>panel().querySelector("dialog[open]"),"original version did not open exact original note");
  if(scenario==="readonly"||scenario==="revoke"){
   await wait(()=>contents().includes("当前无权查看")||contents().includes("没有可显示"),"shared excerpt requires existing underlying ACL");
   check(!contents().includes("Current annual price: 42 CNY."),"creator-only excerpt leaked");
  }else await wait(()=>contents().includes("Current annual price: 42 CNY."),"exact original excerpt not delivered");
  check(proofCalls()===start+1,"expected only one source read for one clicked bound conclusion");
  if(scenario==="source"){geometry();result.textContent="PASS";return;}
  button(panel(),"关闭").click();await nextTick();
  button(twins()[1],"查看原文").click();await wait(()=>contents().includes("交付正文：年付四十二元，月付五元。"),"exact frozen report body");button(panel(),"返回时间线").click();await nextTick();
  if(scenario==="readonly"||scenario==="revoke"){check(!contents().includes(fixture.privateMarker)&&!contents().includes(fixture.pendingQuestion),"private outcome leaked");}
  else check(contents().includes(fixture.pendingQuestion),"actual pending decision missing");
  button(panel(),"意图").click();await wait(()=>contents().includes(fixture.currentGoal),"current intent");
  check(!contents().includes(fixture.rootGoal)&&!contents().includes(fixture.oldGoal),"terminal or superseded intent was exposed");geometry();
  if(scenario==="readonly"||scenario==="revoke")check(!contents().includes(fixture.privateMarker),"private intent leaked");
  if(scenario==="lifecycle"){
    const change=async step=>check((await nativeFetch("/__matter_transition/"+step,{method:"POST"})).ok,"fixture lifecycle failed");
    holdNext=true;panel().querySelector('[aria-label="刷新事项"]').click();await wait(()=>held,"held live read");
    await change("anchor");await change("remaining");await wait(()=>contents().includes("当前没有已记录的进行中意图"),"terminal intent not cleared");
    release();await new Promise(r=>setTimeout(r,100));check(!contents().includes(fixture.currentGoal),"stale response revived old intent");
    button(panel(),"产物与结论").click();await wait(()=>contents().includes("官网套餐清单")&&contents().includes("模型使用指南"),"archived results vanished");
    await change("again");button(panel(),"意图").click();await wait(()=>contents().includes("新一轮当前要求"),"new intent not restored");
  }else if(scenario==="revoke"){
    check((await nativeFetch("/__matter_fixture_revoke",{method:"POST"})).ok,"fixture revoke failed");
    const denied=await nativeFetch("/api/employees/"+fixture.botId+"/tasks/"+fixture.currentTask+"/matter-feed");check(denied.status===404||denied.status===403,"revoked holder can read");
    await wait(()=>!document.body.innerText.includes(fixture.currentGoal),"stale revoked UI");
  }else{
    await choose(fixture.otherActiveMatter);await wait(()=>contents().includes("当前没有已记录的进行中意图"),"invalid last intent revived");
    await choose(fixture.matterId);await wait(()=>contents().includes(fixture.currentGoal),"same-title matters crossed");
    button(panel(),"产物与结论").click();await wait(()=>contents().includes("官网套餐清单"),"missing publications");geometry();
  }
  check(!requests.some(r=>r.method!=="GET"&&(/\/tasks(?:\/|$)/.test(r.path)||r.path.endsWith("/control"))),"timeline mutated a task");
  check(!errors.length,"uncaught application errors");
  result.textContent="PASS";
 }catch(e){result.textContent=e.stack||String(e);}
 finally{
  // Retain rendered state for screenshot, except after error. Browser teardown
  // closes all local realtime connections and leaves no background work.
  if(result.textContent!=="PASS")app?.unmount();
 }
})();
