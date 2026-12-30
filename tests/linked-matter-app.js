import {createVaporApp,nextTick} from "vue";
import App from "/web/src/App.vue";
import "/web/src/style.css";
const f=window.__linked,result=document.getElementById("result"),viewer=new URL(location.href).searchParams.get("role")==="viewer";
const native=window.fetch.bind(window),reads=[];
async function wait(fn,label){const end=Date.now()+11000;do{await nextTick();const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,28));}while(Date.now()<end);throw Error(label+"; "+(document.body.innerText||"").slice(0,700)+"; "+JSON.stringify(reads.slice(-5)));}
function check(x,msg){if(!x)throw Error(msg);}
function tab(label){return [...document.querySelectorAll(".employee-tabs button")].find(b=>b.querySelector(".tab-name")?.textContent.trim()===label&&b.getClientRects().length);}
(async()=>{try{
 const login=await native("/api/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:viewer?"matter-viewer":"matter-owner",password:f.password})});check(login.ok,"synthetic login returned "+login.status);
 history.replaceState(null,"","/employees/"+encodeURIComponent(f.bot)+"/intent");
 window.fetch=async (...args)=>{const res=await native(...args);reads.push([new URL(res.url,location.href).pathname,res.status]);return res;};
 const app=createVaporApp(App);app.mount("#app");
 const entries=()=>[...document.querySelectorAll(".matter-directory-item")];
 const entry=await wait(()=>entries().length===2&&entries().find(x=>x.dataset.matterId===f.matter),"original and independent matters must be visible");
 check(entries().length===2,"the continuation must not form a third matter");
 const expected=viewer?[f.independentMatter,f.matter]:[f.matter,f.independentMatter];
 check(JSON.stringify(entries().map(e=>e.dataset.matterId))===JSON.stringify(expected),"active-first order must be scoped to the user's actual visible activity");
 check(entry.querySelector(".entry-icon")?.dataset.state===(viewer?"quiet":"waiting"),"shared view must not infer owner's private active grant");
 check(entry.querySelector(".item-tag")?.textContent.trim()==="#"+f.anchorTag,"original matter anchor's tag");entry.click();
 const panel=()=>document.querySelector(".matter-workspace"),rows=()=>[...(panel()?.querySelectorAll('li[data-kind="report"]')||[])];
 await wait(()=>rows().some(x=>x.innerText.includes("原来的样例结果")),"original result is on the same timeline");
 if(viewer){check(!rows().some(x=>x.innerText.includes("样例私有结果")),"shared timeline leaks private result");for(const tag of f.batchTags)check(!panel().innerText.includes("#"+tag),"shared timeline leaks private item tag");}
 else {
   const batches=await wait(()=>rows().filter(x=>x.innerText.includes("样例私有结果")).length===2&&rows().filter(x=>x.innerText.includes("样例私有结果")),"both real authorized reports");
   for(const tag of f.batchTags)check(batches.some(row=>row.querySelector(".milestone-tag")?.textContent.trim()==="#"+tag),"per-result tag on the original matter timeline");
   const selectedTag=batches[0].querySelector(".milestone-tag").textContent.trim();
   batches[0].querySelector(".milestone-link").click();
   await wait(()=>panel()?.querySelector("article.opened")?.innerText.includes(selectedTag)&&reads.some(([path,status])=>status===200&&f.versions.some(id=>path.endsWith("/delivery-versions/"+id))),"exact original published version with its own tag");
 }
 (await wait(()=>tab("意图"),"intent tab")).click();
 const intent=await wait(()=>document.querySelector(".bot-intentions"),"active intent view");
 await wait(()=>reads.some(([p,status])=>p.endsWith("/active-intents")&&status===200),"current intent response");
 if(viewer){check(!intent.innerText.includes(f.cadence)&&!intent.innerText.includes("#"+f.planTag),"shared owner grant or tag leaked");}
 else await wait(()=>intent.innerText.includes(f.cadence)&&intent.innerText.includes("#"+f.planTag),"actual user direction with its own tag, not an internal scan");
 tab("产物").click();
 const artifacts=await wait(()=>document.querySelector(".bot-artifacts"),"artifact tab");await wait(()=>reads.some(([p,status])=>p.endsWith("/artifact-feed")&&status===200),"actual artifacts");
 // The compact directory exposes the published summary on its accessible
 // button description. Verify both real report identities and visible tags.
 const reports=()=>[...artifacts.querySelectorAll('li[data-artifact-kind="report"]')];
 const synopsis=row=>row.querySelector(".artifact-opening")?.getAttribute("aria-description")||"";
 if(viewer)await wait(()=>reports().some(r=>synopsis(r).includes("原来的样例结果")&&r.innerText.includes("#"+f.anchorTag))&&
   !artifacts.outerHTML.includes("样例私有结果")&&f.workIds.every(id=>!artifacts.outerHTML.includes(id))&&
   f.batchTags.every(tag=>!artifacts.outerHTML.includes(tag)),"shared retained only public results and tags");
 else await wait(()=>{
   const rows=reports().filter(r=>synopsis(r).includes("样例私有结果"));
   return rows.length===2&&f.workIds.every((id,i)=>rows.some(row=>row.dataset.sourceTask===id&&
     row.querySelector(".item-tag")?.textContent.trim()==="#"+f.batchTags[i]));
 },"both original result cards in the global artifact tab with their own actual tags");
 result.textContent="PASS";
}catch(e){result.textContent=String(e?.stack||e);}})();
