import {createVaporApp,nextTick} from "vue";
import App from "/web/src/App.vue";
import "/web/src/style.css";
const f=window.__shots, viewer=new URL(location.href).searchParams.get("role")==="viewer";
const q=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)],log=[];
const check=(x,msg)=>{if(!x)throw Error(msg);};
async function wait(fn,caption){const until=Date.now()+14000;let v;while(Date.now()<until){await nextTick();v=fn();if(v)return v;await new Promise(r=>setTimeout(r,35));}throw Error(caption+" | "+document.body.innerText.slice(-300)+" | "+log.slice(-6).join(";"));}
(async()=>{try{
 const fetchNative=window.fetch.bind(window);const login=await fetchNative("/api/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:viewer?"shot-viewer":"shot-owner",password:f.password})});check(login.ok,"login fixture");
 window.fetch=async(...args)=>{const r=await fetchNative(...args);log.push(new URL(r.url,location.href).pathname+" "+r.status);return r;};
 history.replaceState(null,"","/employees/"+encodeURIComponent(f.emp)+"/intent");
 createVaporApp(App).mount("#app");
 const row=await wait(()=>all(".matter-directory-item").find(b=>b.textContent.includes("两位浏览器专家")),"click the actual matter in the directory");row.click();
 await wait(()=>q('li[data-activity-task="'+f.task+'"]'),"real activity row");
 const openReport=async()=>{
  const item=await wait(()=>all('li[data-kind="report"] .milestone-link').at(-1),"published report in matter");item.click();
  const im=await wait(()=>all("article.opened img").find(i=>i.alt==="截图"&&i.complete&&i.naturalWidth===320),"exact report renders referenced original");
  check(im.src.includes("/api/files/"),"report selected its original");
 };
 if(viewer){
   check(!q(".shots-trigger"),"a read-only member must not discover private captures");await openReport();
   check(!log.some(s=>s.includes("execution-images")),"shared matter fetched private captures");
 }else{
   check(!log.some(s=>s.includes("execution-images")),"the closed panel must not scan transcripts or fetch thumbnails");
   (await wait(()=>q(".shots-trigger"),"private screenshot entry in original matter")).click();
   await wait(()=>q(".shots-content ul li"),"first gallery page");
   const more=await wait(()=>all(".shots-content button").find(b=>b.textContent.includes("更多截图")),"next gallery page");more.click();
   const gallery=await wait(()=>all(".shots-content ul li").length===19&&all(".shots-content ul li"),"all 19 captures, including oldest uncited");
   const im=await wait(()=>gallery.map(li=>li.querySelector(".shot-open img")).find(i=>i&&i.complete&&i.naturalWidth===320),"real bytes decode");
   im.closest("button").click();await wait(()=>q('dialog[open] img')?.naturalWidth===320,"open original at full resolution");
   q('dialog[open] button').click();
   const links=gallery.map(el=>el.querySelector("a")),sources=new Set(links.map(l=>l.href));check(sources.size===2&&links.every(l=>l.href.includes("/employees/"+f.emp+"/sessions/")),"exact two source phases only");
   // Every thumbnail loads lazily; scroll the removed file into the viewport to verify its honest unavailable label.
   for(const el of gallery){el.scrollIntoView({block:"center"});await new Promise(r=>setTimeout(r,10));}
   await wait(()=>all(".shots-content .missing").length===1,"deleted original is marked unavailable");
   await openReport();
   (await wait(()=>all(".employee-tabs button").find(b=>b.querySelector(".tab-name")?.textContent.trim()==="产物"&&b.getClientRects().length),"artifact tab")).click();
   const card=await wait(()=>q(".bot-artifacts .artifact-opening"),"published report in artifacts");card.click();
   await wait(()=>all(".artifact-detail-panel img").find(i=>i.alt==="截图"&&i.complete&&i.naturalWidth===320),"artifact original image decodes");
   (await wait(()=>q('.artifact-detail-panel button[aria-label="上一版"]:not([disabled])'),"previous exact version")).click();
   await wait(()=>q(".artifact-detail-panel")?.innerText.includes("首版无配图")&&!all(".artifact-detail-panel img").some(i=>i.alt==="截图"),"earlier version does not inherit later screenshot");
   (await wait(()=>q('.artifact-detail-panel button[aria-label="下一版"]:not([disabled])'),"next exact version")).click();
   await wait(()=>all(".artifact-detail-panel img").find(i=>i.alt==="截图"&&i.naturalWidth===320),"later version still renders its own image");
   q(".artifact-detail-heading .artifact-matter").click();
   const galleryEntry=await wait(()=>all(".shots-trigger").find(b=>b.getClientRects().length),"return from the artifact to its exact matter");
   if(galleryEntry.getAttribute("aria-expanded")!=="true")galleryEntry.click();
   await wait(()=>all(".shots-content li img").some(i=>i.naturalWidth===320),"matter screenshots available after revisiting");
   galleryEntry.scrollIntoView({block:"start"});
 }
 q("#result").textContent="PASS";
}catch(e){q("#result").textContent=String(e?.stack||e);}})();