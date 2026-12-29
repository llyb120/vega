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
 const checkTimeline=()=>{
   check(!q(".shots-trigger,.matter-execution-images")&&!q(".unified-timeline").innerText.includes("执行截图"),"no execution screenshot action in matters");
   check(!log.some(s=>s.includes("execution-images")),"reading a matter must not fetch private browser captures");
 };
 checkTimeline();
 await openReport();
 if(!viewer){
   (await wait(()=>all(".employee-tabs button").find(b=>b.querySelector(".tab-name")?.textContent.trim()==="产物"&&b.getClientRects().length),"artifact tab")).click();
   const card=await wait(()=>q(".bot-artifacts .artifact-opening"),"published report in artifacts");card.click();
   await wait(()=>all(".artifact-detail-panel img").find(i=>i.alt==="截图"&&i.complete&&i.naturalWidth===320),"artifact original image decodes");
   (await wait(()=>q('.artifact-detail-panel button[aria-label="上一版"]:not([disabled])'),"previous exact version")).click();
   await wait(()=>q(".artifact-detail-panel")?.innerText.includes("首版无配图")&&!all(".artifact-detail-panel img").some(i=>i.alt==="截图"),"earlier version does not inherit later screenshot");
   (await wait(()=>q('.artifact-detail-panel button[aria-label="下一版"]:not([disabled])'),"next exact version")).click();
   await wait(()=>all(".artifact-detail-panel img").find(i=>i.alt==="截图"&&i.naturalWidth===320),"later version still renders its own image");
   q(".artifact-detail-heading .artifact-matter").click();
   await wait(()=>all('li[data-activity-task="'+f.task+'"]').some(el=>el.getClientRects().length),"return from the artifact to its exact matter");
   checkTimeline();
 }
 q("#result").textContent="PASS";
}catch(e){q("#result").textContent=String(e?.stack||e);}})();