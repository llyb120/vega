import {createVaporApp,nextTick} from "vue";
import App from "/web/src/App.vue";
import "/web/src/style.css";
const f=window.__timelineFixture,pw=window.__timelinePassword,result=document.querySelector("#result"),q=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)];
const rows=()=>all(".matter-workspace .unified-timeline>li[data-kind]");
const taskRows=()=>rows().filter(r=>r.dataset.activityTask===f.browserRetry);
const earlier=()=>all(".matter-workspace button").find(x=>x.textContent.trim()==="更早的进展"&&x.getClientRects().length);
const detailScroll=()=>q(".matter-workspace .detail-scroll");
const check=(x,label)=>{if(!x)throw Error(label+"; "+document.body.innerText.slice(0,700));};
async function wait(fn,label){const end=Date.now()+15000;do{await nextTick();const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,30));}while(Date.now()<end);throw Error(label+"; "+document.body.innerText.slice(0,700));}
(async()=>{try{
 const raw=window.fetch.bind(window),login=await raw("/api/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:"one-timeline-owner",password:pw})});check(login.ok,"real synthetic login");
 let intercepted=false,resumed=false;const receipts=[];
 window.fetch=async(input,init={})=>{
  const u=new URL(input,location.href),feed=u.pathname.endsWith("/matter-feed")&&u.searchParams.get("unified")==="1"&&!u.searchParams.has("exact");
  const older=feed&&u.searchParams.has("before");
  if(older&&!intercepted){
   intercepted=true;
   const transition=await raw("/__one_timeline/paged-resume",{method:"POST"});check(transition.ok,"authentic host in-place resume");
   resumed=true;
   // The honest in-flight old request may arrive after a live update; return
   // its real old-cursor response rather than simulating the API or fabricating 409.
   const r=await raw(input,{...init,signal:undefined});receipts.push({older,status:r.status});return r;
  }
  const r=await raw(input,init);if(feed)receipts.push({older,status:r.status});return r;
 };
 history.replaceState(null,"","/employees/"+f.bot+"/intent");createVaporApp(App).mount("#app");
 (await wait(()=>q('[data-matter-id="'+f.matter+'"]'),"exact original populated matter")).click();
 await wait(()=>earlier()&&taskRows().length===1&&taskRows()[0].dataset.status==="failed","visible actual failed source and a second page");
 const initial=rows().length,read=detailScroll();
 earlier().scrollIntoView({block:"end"});
 await nextTick();
 const anchor=rows().find(el=>el.getBoundingClientRect().bottom>read.getBoundingClientRect().top&&el.dataset.activityTask!==f.browserRetry);
 const key=anchor?.dataset.timelineKey,offset=anchor?.getBoundingClientRect().top;
 check(key&&read.scrollTop>0,"actual initial scrolled reading position");const start=receipts.length;
 earlier().click();
 await wait(()=>resumed&&receipts.slice(start).some(r=>r.older&&r.status===409),"real stale cursor must be rejected");
 await wait(()=>rows().length>initial&&taskRows().length===1&&taskRows()[0].dataset.status==="queued"&&receipts.slice(start).some(r=>!r.older&&r.status===200),"single click must recover by fresh scoped read and reach earlier rows");
 const same=rows().find(r=>r.dataset.timelineKey===key);
 check(same&&Math.abs(same.getBoundingClientRect().top-offset)<=20,"actual reading anchor stays near prior offset, without jump to top");
 check(!q(".matter-workspace [role=alert]"),"stale cursor recovery must not leave a spurious error");
 check(rows().every((r,i,a)=>!i||Number(a[i-1].dataset.at)>=Number(r.dataset.at)),"single timeline remains chronological");
 check(receipts.slice(start).filter(r=>r.older&&r.status===409).length===1,"no repeated stale retry loop");
 result.textContent="PASS";
}catch(e){result.textContent=String(e.stack||e);}})();
