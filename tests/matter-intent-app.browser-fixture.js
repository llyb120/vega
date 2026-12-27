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
 throw Error(label+"; "+(document.body.innerText||"").slice(0,1000)+"; errors="+errors.join(";")+"; requests="+JSON.stringify(requests.slice(-8)));
}
const panel=()=>document.querySelector(".matter-workspace"),contents=()=>panel()?.innerText||"";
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
async function verifyPreviewExport(container,expected,excluded){
      const previewCount=(await (await nativeFetch("/__matter_preview_receipt")).json()).length;
      const originalOpen=window.open;let tab;window.open=(...args)=>{tab=originalOpen.apply(window,args);return tab;};
      try{
       button(container,"HTML 预览").click();
       let previewURL="";
       const deadline=Date.now()+12000;
       while(Date.now()<deadline){const urls=await (await nativeFetch("/__matter_preview_receipt")).json();if(urls.length>previewCount){previewURL=urls.at(-1);break;}await new Promise(r=>setTimeout(r,60));}
       check(tab&&previewURL.startsWith("/preview/html/"),"actual browser form did not materialize selected version");
       const html=await nativeFetch(previewURL);const text=await html.text();
       check(html.ok&&text.includes(expected)&&excluded.every(x=>!text.includes(x)),"native HTML preview mixed frozen versions");
      }finally{window.open=originalOpen;tab?.close();}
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
}
(async()=>{
 try{
  const username=["readonly","rsi-readonly","nav-cold-readonly", "artifact-readonly","intention-readonly","matter-revisions-readonly"].includes(scenario)?"matter-viewer":["revoke","artifact-revoke","intention-revoke"].includes(scenario)?"matter-member":"matter-owner";
  // Real local synthetic account: native browser cookie/CSRF login,
  // no mocked application API, no paid provider or actual user data.
  const login=await nativeFetch("/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username,password:fixture.password})});
  check(login.ok,"synthetic login failed");
  const isIntent=scenario==="intentions"||scenario.startsWith("intention-");
  const selectedBot=scenario.startsWith("matter-revisions")?fixture.revisionBot:isIntent?fixture.intentBot:(scenario.startsWith("responsive")||["navigation","nav-cold"].includes(scenario))?fixture.responsiveBot:scenario.startsWith("rsi")?fixture.rsiBot:scenario==="first"?fixture.emptyBot:scenario==="pages"||scenario==="directory"?fixture.pagedBot:fixture.botId;
  const coldAnchor=scenario==="nav-cold"?fixture.responsiveB:scenario==="nav-cold-readonly"?fixture.dotRoot:"";
  const directoryURL="/employees/"+encodeURIComponent(selectedBot)+"/intent";
  history.replaceState(null,"",(isIntent?"/employees/"+encodeURIComponent(selectedBot)+"/intentions":scenario==="artifacts"||scenario.startsWith("artifact-")?"/employees/"+encodeURIComponent(selectedBot)+"/artifacts":directoryURL)+(coldAnchor?"/"+encodeURIComponent(coldAnchor):""));
  window.fetch=async(url,init={})=>{
   const u=new URL(url,location.href), method=String(init.method||"GET").toUpperCase();
   const receipt={path:u.pathname,query:u.search,method,status:"pending"};if(u.pathname.startsWith("/api/"))requests.push(receipt);
   if(holdNext&&(u.pathname.endsWith("/matter-feed")||(u.pathname.endsWith("/artifact-feed")||u.pathname.endsWith("/active-intents"))&&u.searchParams.has("exact"))){
    holdNext=false;
    // Capture an authentic earlier response. Ignore client cancellation in this
    // one transport operation to test the component generation guard as well.
    const res=await nativeFetch(url,{...init,signal:undefined});const bytes=await res.arrayBuffer();
    held=true;await new Promise(r=>release=r);
    return new Response(bytes,{status:res.status,headers:res.headers});
   }
   const response=await nativeFetch(url,init);receipt.status=response.status;
   if(["dot-reply","responsive-reply"].includes(scenario)&&method==="POST"&&u.pathname.endsWith("/messages")){receipt.body=JSON.parse(init.body);if(scenario==="dot-reply"&&requests.filter(r=>r.body?.matterReply).length===1)throw Error("synthetic lost acknowledgement");}
   return response;
  };
  app=createVaporApp(App);app.config.errorHandler=e=>errors.push(String(e));app.mount("#app");
  if(scenario.startsWith("matter-revisions")){
    await wait(()=>entries().some(e=>e.dataset.matterId===fixture.revisionMatter),"actual registered matter");
    await choose(fixture.revisionMatter);
    const reports=()=>[...(panel()?.querySelectorAll(".feed li[data-kind]")||[])].filter(e=>["report","archive_report"].includes(e.dataset.kind));
    const [v1,v2,v3,v4]=fixture.revisionBodies,ids=fixture.revisionIds,readonly=scenario.endsWith("readonly");
    await wait(()=>reports().length&&reports()[0].innerText.includes(v3),"published third revision must be the visible matter result");
    check(reports().length===1&&!contents().includes(v1)&&!contents().includes(v2)&&!contents().includes(v4),"one publication-led slot per exact family");
    const counts=()=>[requests.filter(r=>r.path.endsWith("/matter-feed")&&r.query.includes("exact=")).length,requests.filter(r=>r.path.includes("/delivery-versions/")&&!r.path.endsWith("/proof")).length];
    const open=()=>panel().querySelector("article.opened"),prev=()=>button(open(),"上一版"),next=()=>button(open(),"下一版");
    const shown=async(i,before)=>{await wait(()=>open()?.innerText.includes(fixture.revisionBodies[i]),"actual exact version "+(i+1));check(fixture.revisionBodies.every((text,j)=>i===j||!open().innerText.includes(text)),"versions mixed in report detail");
      check(counts().every((c,k)=>c===before[k]+1),"each clicked revision reads just one exact event and one exact immutable version");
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
    button(open(),"返回时间线").click();await wait(()=>reports().length===1,"single family remains folded after navigation");check(reports()[0].innerText.includes(v3),"saved draft-like version replaced latest publication");
    if(!readonly){
      before=counts();reports()[0].querySelector(".milestone-link").click();await shown(2,before);before=counts();prev().click();await shown(1,before);
      navTab("产物").click();
      const card=await wait(()=>[...document.querySelectorAll(".bot-artifacts li")].find(el=>el.querySelector(".artifact-opening")&&el.innerText.includes(v3)),"same publication-led Bot artifact");
      check(!document.querySelector(".bot-artifacts").innerText.includes(v2)&&!document.querySelector(".bot-artifacts").innerText.includes(v4),"saved version became another published artifact");
      card.querySelector(".artifact-opening").click();
      const detail=()=>card.querySelector(".artifact-opened");
      await wait(()=>detail()?.innerText.includes(v3),"same V3 current artifact");await verifyNotes(detail(),currentNote,false,"第二版");
      card.querySelector('[aria-label="上一版"]').click();await wait(()=>detail()?.innerText.includes(v2),"same exact V2 historical artifact");
      await verifyNotes(detail(),oldNote,false,"第三版");
      if(innerWidth===390)await verifyPreviewExport(detail(),v2,[v1,v3,v4]);
      card.querySelector('[aria-label="下一版"]').click();await wait(()=>detail()?.innerText.includes(v3),"same V3");
      card.querySelector('[aria-label="下一版"]').click();await wait(()=>detail()?.innerText.includes(v4),"same V4 unpublished saved original");await verifyNotes(detail(),null);
      card.querySelector('[aria-label="上一版"]').click();await wait(()=>detail()?.innerText.includes(v3),"same V3 after V4");
      navTab("事项").click();await wait(()=>entries().length,"return same matter");
      await choose(fixture.revisionMatter);await wait(()=>reports().length===1,"same main result after tab return");
      reports()[0].querySelector(".milestone-link").click();await wait(()=>open()?.innerText.includes(v3),"reopen exact current report after artifact");
      prev().click();await wait(()=>open()?.innerText.includes(v2),"actual previous report toolbar for final screenshot");
    }
    result.textContent="PASS";return;
  }
  if(isIntent){
    const view=()=>document.querySelector(".bot-intentions"),items=()=>[...(view()?.querySelectorAll("li[data-intent-slot]")||[])],row=id=>items().find(x=>x.dataset.sourceTask===id);
    const a=()=>row(fixture.intentA),b=()=>row(fixture.intentB);
    await wait(()=>b()&&(scenario==="intention-revoke"||a()),"real live intentions in one matter");
    check(navTab("意图")?.getAttribute("aria-current")==="page","intention is not a top-level tab");
    check(items().length===2||scenario==="intention-revoke"&&items().length===1,"terminal or duplicated intention surfaced");
    check(view().querySelectorAll(".intent-matter-heading").length===1,"same matter must have a single group heading");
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
    if(innerWidth<768)check(!detailVisible(),"restored mobile detail remained after Back");
    history.back();await wait(()=>location.pathname.endsWith("/settings"),"only second Back may go to settings");
    history.forward();await wait(()=>location.pathname.endsWith("/intent")&&directoryVisible(),"forward to real directory");
    history.forward();await wait(()=>detailVisible()&&contents().includes("乙产物 1"),"forward to restored B");
    if(innerWidth<768){
      const back=panel().querySelector('[aria-label="返回事项列表"]');back.click();back.click();await wait(()=>directoryVisible()&&!detailVisible()&&location.pathname.endsWith("/intent"),"internal back stays in matters");
      await choose(fixture.responsiveMatterB);await wait(()=>location.pathname.endsWith("/intent/"+encodeURIComponent(fixture.responsiveB)),"second selection route");
    }
    history.back();await wait(()=>location.pathname.endsWith("/intent")&&directoryVisible(),"browser back must return to matter list rather than settings");
    if(innerWidth<768)check(!detailVisible(),"browser back left stale mobile detail");
    history.forward();await wait(()=>detailVisible()&&contents().includes("乙产物 1")&&location.pathname.endsWith("/intent/"+encodeURIComponent(fixture.responsiveB)),"browser forward must restore exact matter");
    check(same(),"header geometry shifted after back/forward");geometry();result.textContent="PASS";return;
  }
  if(scenario==="artifacts"||scenario.startsWith("artifact-")){
    const workspace=()=>document.querySelector(".bot-artifacts"),artRows=()=>[...(workspace()?.querySelectorAll("li[data-artifact-key]")||[])],find=name=>artRows().find(e=>e.querySelector(".artifact-title")?.textContent.includes(name)&&(name!=="官网套餐清单"||e.querySelector(".artifact-matter")?.textContent==="官网套餐与额度调查"));
    await wait(()=>workspace()&&artRows().length,"real Bot artifact feed");
    check(navTab("产物")?.getAttribute("aria-current")==="page","artifact is a top-level tab");
    const findMore=async(name)=>{for(let i=0;i<8&&!find(name)&&workspace().querySelector(".artifact-more");i++){const n=artRows().length;workspace().querySelector(".artifact-more").click();await wait(()=>artRows().length>n||!workspace().querySelector(".artifact-more"),"actual next page");}return find(name);};
    const newest=await findMore("官网套餐清单");check(newest,"same-family latest real artifact missing");
    check(artRows().filter(e=>e.querySelector(".artifact-title")?.textContent.includes("官网套餐清单")&&e.querySelector(".artifact-matter")?.textContent==="官网套餐与额度调查").length===1,"same version family has duplicate main slot");
    check(artRows().some(e=>e.querySelector(".artifact-title")?.textContent.includes("官网套餐清单")&&e.querySelector(".artifact-matter")?.textContent==="核对平台套餐与模型额度"),"independent same-name artifact was incorrectly collapsed");
    check(newest.innerText.includes("四十二元")&&!newest.innerText.includes("四十八元"),"latest visible summary must be current only");
    const originalSlots=artRows().map(e=>e.dataset.artifactKey);
    newest.querySelector(".artifact-opening").click();await wait(()=>newest.querySelector('[aria-label="上一版"]:not(:disabled)'),"actual current artifact detail");
    newest.querySelector('[aria-label="上一版"]').click();await wait(()=>newest.querySelector(".artifact-opened")?.innerText.includes("四十八元"),"old version in same display slot");
    check(JSON.stringify(artRows().map(e=>e.dataset.artifactKey))===JSON.stringify(originalSlots),"version navigation created another slot");
    newest.querySelector('[aria-label="下一版"]').click();await wait(()=>newest.querySelector(".artifact-opened")?.innerText.includes("四十二元"),"next returns current original");
    if(scenario==="artifact-cross-bot"){
      holdNext=true;newest.querySelector('[aria-label="上一版"]').click();await wait(()=>held,"capture actual older artifact while changing Bot");
      const previousURL="/employees/"+encodeURIComponent(fixture.botId)+"/artifacts",otherURL="/employees/"+encodeURIComponent(fixture.responsiveBot)+"/artifacts";
      history.pushState(null,"",otherURL);history.back();await wait(()=>location.pathname===previousURL,"actual browser return before cross-Bot");
      history.forward();await wait(()=>location.pathname===otherURL&&workspace()&&find("甲产物 18"),"other Bot real artifact stream");
      release();await nextTick();await new Promise(r=>setTimeout(r,50));
      check(!workspace().innerText.includes("官网套餐清单")&&!workspace().innerText.includes("四十八元")&&!workspace().querySelector(".artifact-opened"),"late old Bot artifact leaked into new scope");
      history.back();await wait(()=>location.pathname===previousURL&&workspace()&&find("官网套餐清单"),"return to original Bot actual artifact stream");
      check(!workspace().querySelector(".artifact-opened"),"old exact detail reopened by late response");result.textContent="PASS";return;
    }
    if(scenario==="artifact-readonly"){
      check(!artRows().some(e=>e.querySelector(".archived-label")),"owner-only old archive exposed to shared viewer");
      check(!requests.some(r=>r.path.endsWith("/matter-feed")),"global artifact screen crawled individual matters");
      result.textContent="PASS";return;
    }
    if(scenario==="artifact-revoke"){
      holdNext=true;newest.querySelector('[aria-label="上一版"]').click();await wait(()=>held,"captured authenticated older artifact response");
      const revoke=await nativeFetch("/__matter_fixture_revoke",{method:"POST"});check(revoke.ok,"revoke fixture failed");release();
      await wait(()=>!workspace()||!workspace().innerText.includes("官网套餐清单"),"revoked artifact screen must clear");
      check(!workspace()?.innerText.includes("四十八元"),"late previous-version response leaked after revocation");result.textContent="PASS";return;
    }
    const archive=await findMore("归档报告");check(archive,"real saved archive report missing");archive.querySelector(".artifact-opening").click();
    await wait(()=>archive.querySelector(".artifact-opened")?.innerText.includes("归档新版：十一元"),"archived report actual latest snapshot");
    archive.querySelector('[aria-label="上一版"]').click();await wait(()=>archive.querySelector(".artifact-opened")?.innerText.includes("归档初版：十二元"),"exact old archived body");
    const file=[...archive.querySelectorAll(".artifact-files a")].find(e=>e.textContent.includes("历史来源.txt"));check(file,"old original attachment missing");
    const bytes=await nativeFetch(file.getAttribute("href"));check(bytes.ok&&(await bytes.text())==="原始附件","old attachment changed to latest");
    if(scenario==="artifact-preview"){
      const zip=[...archive.querySelectorAll(".artifact-files a")].find(e=>e.textContent.includes("下载原版网页（ZIP）"));check(zip,"exact original report preview archive missing");
      const zipRes=await nativeFetch(zip.getAttribute("href"));check(zipRes.ok&&(await zipRes.arrayBuffer()).byteLength>14,"cannot download original frozen preview archive");
      archive.querySelector('[aria-label="下一版"]').click();await wait(()=>archive.querySelector(".artifact-opened")?.innerText.includes("归档新版：十一元"),"latest report loaded");
      check(!archive.innerText.includes("下载原版网页（ZIP）"),"new report borrowed old preview");
      for(const [title,expected] of [["历史纯网页","旧版纯网页内容"],["原生纯网页","当前真实纯网页内容"]]){
        const row=await findMore(title);check(row,title+" missing from actual artifact timeline");
        row.querySelector(".artifact-opening").click();const link=await wait(()=>[...row.querySelectorAll(".artifact-files a")].find(a=>a.textContent.includes("打开原网页预览")),title+" original preview link");
        check(!row.innerText.includes("原文未留存"),"pure original HTML falsely shown as missing");
        const html=await nativeFetch(link.getAttribute("href"));check(html.ok&&(await html.text()).includes(expected),title+" must read original authenticated preview bytes");
        row.scrollIntoView({block:"center"});
        if(title==="原生纯网页"){
          const section=row.querySelector(".artifact-opened");check(button(section,"批注"),"native step direct annotation missing");
          const note="原版批注 原生网页";
          await saveSelectedNote(section,note,title);
          const latest=await findMore(title);
          if(!latest.querySelector(".artifact-opened"))latest.querySelector(".artifact-opening").click();
          const reopened=await wait(()=>latest.querySelector(".artifact-opened .publication-actions")&&latest.querySelector(".artifact-opened"),"native step original re-opened");
          await verifyNotes(reopened,note);
        }
      }
      result.textContent="PASS";return;
    }
    if(scenario==="artifact-versions"){
      const old=archive.querySelector(".artifact-opened");check(button(old,"HTML 预览")&&button(old,"导出")&&button(old,"批注"),"artifact direct exact toolbar absent");
      const note="原版批注 归档 "+innerWidth;
      await saveSelectedNote(old,note,"历史来源.txt");await verifyNotes(old,note);
      archive.querySelector('[aria-label="下一版"]').click();await wait(()=>archive.querySelector(".artifact-opened")?.innerText.includes("归档新版：十一元"),"real current artifact");
      await verifyNotes(archive.querySelector(".artifact-opened"),null);
      archive.scrollIntoView({block:"start"});result.textContent="PASS";return;
    }
    // Hold a genuine exact response across a tab switch. The stale request
    // must never restore an obsolete card after its component is destroyed.
    holdNext=true;newest.querySelector(".artifact-opening").click();await wait(()=>held,"hold old exact response");
    navTab("对话").click();await wait(()=>!workspace(),"artifact workspace unmounted on tab switch");release();held=false;
    navTab("产物").click();await wait(()=>workspace()&&find("官网套餐清单"),"fresh artifact list after tab switch");
    check(!workspace().querySelector(".artifact-opened"),"late exact detail recreated obsolete card");
    const latest=find("官网套餐清单");latest.querySelector(".artifact-matter").click();
    await wait(()=>panel()&&detailVisible()&&contents().includes("官网套餐清单"),"artifact links back to exact matter");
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
  if(scenario==="responsive"){
    await wait(()=>entries().length>=18&&entry(fixture.responsiveMatterA)&&entry(fixture.responsiveMatterB),"real multi-matter responsive list",25000);
    const head=document.querySelector(".employee-header"),headerBox=()=>[head,head.querySelector(".identity-avatar"),head.querySelector(".identity-text"),head.querySelector(".employee-tabs"),navTab("事项")].map(e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height];});
    const initial=headerBox();
    check(initial.every(r=>r[2]>0&&r[3]>0),"common header identity/tab missing");
    const size=()=>Math.round(panel().getBoundingClientRect().width),wide=()=>panel().dataset.wide==="true";
    check(wide()===(size()>=760),"wrong container mode "+size());
    const initialWide=wide();
    const countReads=()=>requests.filter(r=>r.path.endsWith("/matter-feed")||r.path.endsWith("/matters")).length;
    const pick=async id=>{if(directoryVisible())entry(id)?.scrollIntoView({block:"nearest"});await choose(id);};
    const edit=(input,value)=>{input.value=value;input.dispatchEvent(new Event("input",{bubbles:true}));};
    const input=()=>panel().querySelector('[aria-label="回复此事项"]'),scroll=()=>panel().querySelector(".detail-scroll");
    await pick(fixture.responsiveMatterA);await wait(()=>contents().includes("甲产物 18")&&input(),"A actual timeline & reply");
    check(panel().querySelector(".timeline-heading").getBoundingClientRect().top<=(initialWide?220:245),"matter header takes too much vertical space");
    check([...panel().querySelectorAll(".feed li[data-kind]")].length>=15,"real A long feed did not load");
    edit(input(),"甲事项本地未发草稿");await nextTick();
    scroll().scrollTop=scroll().scrollHeight;await new Promise(r=>setTimeout(r,80));const aTop=scroll().scrollTop;
    check(aTop>100,"A did not actually scroll");
    const aInput=input();aInput.focus();const aBox=()=>input()?.getBoundingClientRect();
    check(aBox().height>=44&&aBox().bottom<=innerHeight+1,"touchable same matter footer");
    if(innerWidth>=1280){
      const page=panel().closest(".matter-page"),old=page.getAttribute("style");const calls=countReads();
      page.style.flex="0 0 auto";
      for(const width of [650,740,760,820]){
        page.style.width=width+"px";page.style.maxWidth="100%";
        await wait(()=>size()===width&&wide()===(width>=760),"actual container threshold "+width);
        await new Promise(r=>setTimeout(r,70));
        check(detailVisible()&&directoryVisible()===(width>=760),"pane arrangement disagrees with actual width");
        check(input()===aInput&&document.activeElement===aInput&&aInput.value==="甲事项本地未发草稿","resize stole focus or draft");
        check(countReads()===calls,"resize created extra network read");geometry();
      }
      if(old===null)page.removeAttribute("style");else page.setAttribute("style",old);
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
    const reply=panel().querySelector(".matter-reply"),column=panel().querySelector(".detail-column");
    check(reply&&Math.abs(reply.getBoundingClientRect().left-(column.getBoundingClientRect().left+parseFloat(getComputedStyle(column).paddingLeft)))<3,"reply not aligned with matter content: "+reply?.getBoundingClientRect().left+" vs "+(column.getBoundingClientRect().left+parseFloat(getComputedStyle(column).paddingLeft)));geometry();
    result.textContent="PASS";return;
  }
  if(scenario==="dot-directory"||scenario==="dot"||scenario==="dot-reply"){
    await wait(()=>entries().some(e=>e.dataset.matterId===fixture.dotMatter),"genuine Dot-style directory");
    const row=entry(fixture.dotMatter);check(row.querySelector(".entry-preview").innerText.includes("六种模型")||row.querySelector(".entry-preview").innerText.includes("模型"),"real recent summary not shown");
    check(document.querySelector(".employee-header .identity-avatar")?.getClientRects().length&&!panel().querySelector(".directory-avatar"),"shared BOT identity missing or duplicated");
    const style=getComputedStyle(row);check(style.borderTopWidth==="0px"&&style.borderRadius==="0px","directory is still a card stack");
    if(scenario==="dot-directory"){check(directoryVisible()&&!detailVisible(),"mobile directory needs independent screen");geometry();result.textContent="PASS";return;}
    await choose(fixture.dotMatter);await wait(()=>contents().includes("官网套餐清单")&&contents().includes("模型目录")&&contents().includes("核实模型最新倍率"),"genuine latest milestones");
    const rows=[...panel().querySelectorAll(".feed li")];check(rows[0].innerText.includes("事项开始"),"real creation node missing");
    check(rows.some(e=>e.querySelector(".milestone-dot.done"))&&rows.some(e=>e.querySelector(".milestone-dot:not(.done)")),"real terminal and ongoing markers missing");
    check(rows.every(e=>getComputedStyle(e).borderTopWidth==="0px"),"progress still has large cards");
    const xs=rows.map(e=>e.querySelector("h3,.milestone-title").getBoundingClientRect().left);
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
    old.querySelector(".milestone-link").click();await wait(()=>contents().includes("最初生效目标")&&contents().includes("返回时间线"),"open exact prior effective intent");
    button(panel(),"返回时间线").click();await change("intent-ended");
    await wait(()=>contents().includes("当前没有已记录的进行中意图"),"terminal task intent still visible");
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
    const id=tail.dataset.matterId;await choose(id);await wait(()=>contents().includes("还没有已登记的产物"),"selected old matter");
    holdNext=true;panel().querySelector('[aria-label="刷新事项"]').click();await wait(()=>held,"refresh reached exact chosen matter");
    check(selectedEntry()?.dataset.matterId===id,"refresh replaced selected older matter");
    check(entries().length===31,"selected older matter not retained");release();
    await wait(()=>contents().includes("还没有已登记的产物"),"selected matter settled");
    check(selectedEntry()?.dataset.matterId===id,"late refresh changed chosen matter");geometry();result.textContent="PASS";return;
  }
  await wait(()=>entries().length,"real App did not load matters",25000);
  if(innerWidth<=760){
   check(directoryVisible()&&!detailVisible(),"mobile directory must precede selection");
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
  check(legacy&&legacy.dataset.matterId!==fixture.legacyId,"genuine old source missing from single directory");
  if(scenario==="owner"||scenario==="history"){
    await choose(legacy.dataset.matterId);
    async function originals(){
      await wait(()=>contents().includes("打开原记录")||button(panel(),"查看相关原记录"),"original entry missing");
      const show=button(panel(),"查看相关原记录");if(show)show.click();
      await wait(()=>contents().includes("打开原记录"),"historical original missing");
      return [...panel().querySelectorAll(".archive li")].find(e=>e.textContent.includes("历史独立记录"));
    }
    const id=legacy.dataset.matterId;
    for(let repeat=0;repeat<(innerWidth===320&&scenario==="owner"?3:1);repeat++){
      const row=await originals();check(row,"exact old root missing from original records");
      button(row,"打开原记录").click();await wait(()=>location.pathname.endsWith("/tasks/"+fixture.legacyId),"old link must open the exact original");
      navTab("事项").click();await wait(()=>selectedEntry()?.dataset.matterId===id,"return from historical original keeps the same matter "+repeat);
    }
    await wait(()=>contents().includes(fixture.legacyGoal),"historical current intent disappeared");
    await wait(()=>panel().querySelector('[data-kind="archive_report"]')&&panel().querySelectorAll('[data-kind="history_edge"]').length===2,"original continuations and archived report missing from main rail");
    const historicalRows=()=>[...panel().querySelectorAll(".feed li[data-kind]")];
    const steps=historicalRows().filter(e=>e.dataset.kind==="history_edge");
    check(steps[0].innerText.includes("继续处理：关联旧记录")&&steps[0].innerText.includes("基于：历史独立记录"),"first historical edge lost its actual source");
    check(steps[1].innerText.includes("重新处理：历史重新核对")&&steps[1].innerText.includes("基于：关联旧记录"),"retry lost its actual parent");
    const originalReport=historicalRows().find(e=>e.dataset.kind==="archive_report");check(originalReport.innerText.includes("原始价格报告")&&originalReport.innerText.includes("基于：关联旧记录")&&!originalReport.innerText.includes("已发布"),"archive was not clearly distinguished from new publication");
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
   check([...panel().querySelectorAll(".feed li")].indexOf(li)>[...panel().querySelectorAll(".feed li")].indexOf(row),"real chronology reversed");
  }else if(scenario==="readonly"||scenario==="revoke")check(!contents().includes(clarification),"another actor's private input leaked");
  li.querySelector(".milestone-link").click();await wait(()=>contents().includes("修订版：套餐年付四十二元。")&&contents().includes("返回时间线"),"exact current source");
  button(panel(),"上一版").click();await wait(()=>contents().includes("初版：套餐年付四十八元。")&&!contents().includes("修订版：套餐年付四十二元。"),"exact previous revision");
  button(panel(),"返回时间线").click();await nextTick();
  const folded=[...panel().querySelectorAll(".feed li")].find(i=>i.textContent.includes("官网套餐清单"));
  check(folded&&!folded.innerText.includes("初版：套餐年付四十八元。"),"older source only available through exact detail");
  const twins=()=>[...panel().querySelectorAll(".feed li")].filter(i=>i.textContent.includes("结论：官网年付为四十二元。"));
  check(twins().length===2,"two separately published same-matter conclusions required");
  const proofCalls=()=>requests.filter(r=>r.path.endsWith("/proof")).length;
  const start=proofCalls();
  // Chronology is oldest to newest: the real first sibling is supported;
  // the later identical-sentence report is not. Open each exact detail.
  check(!button(twins()[1],"结论依据"),"proof button must not clutter normal timeline");
  twins()[1].querySelector(".milestone-link").click();await wait(()=>contents().includes("本版没有可直接对应这句话的依据。"),"unsupported sibling borrowed older evidence");
  check(!button(panel(),"结论依据")&&proofCalls()===start,"missing source searched other reports");
  button(panel(),"返回时间线").click();await nextTick();
  twins()[0].querySelector(".milestone-link").click();await wait(()=>button(panel(),"结论依据"),"exact supported summary lacks evidence action");button(panel(),"结论依据").click();await wait(()=>panel().querySelector("dialog[open]"),"original version did not open exact original note");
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
  check(!contents().includes(fixture.rootGoal)&&!contents().includes(fixture.oldGoal),"terminal or superseded intent was exposed");geometry();
  check(contents().includes(fixture.mixedGoal),"active historical continuation missing from the same matter");
  const mixedCards=[...panel().querySelectorAll(".feed li")].filter(e=>e.textContent.includes(fixture.mixedGoal));check(mixedCards.length===1,"duplicated projected current intent");
  mixedCards[0].querySelector(".milestone-link").click();await wait(()=>contents().includes(fixture.mixedGoal)&&contents().includes("返回时间线"),"exact original intent");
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
    await change("anchor");await change("remaining");await wait(()=>contents().includes("当前没有已记录的进行中意图"),"terminal intent not cleared");
    await wait(()=>panel().querySelector(".matter-heading .matter-status")?.textContent==="暂无进行中工作","matter state didn't settle with actual terminal transitions");
    release();await new Promise(r=>setTimeout(r,100));check(!contents().includes(fixture.currentGoal),"stale response revived old intent");
    await wait(()=>contents().includes("官网套餐清单")&&contents().includes("模型使用指南"),"archived results vanished");
    await change("again");await wait(()=>contents().includes("新一轮当前要求"),"new intent not restored");
  }else if(scenario==="revoke"){
    const revoked=await nativeFetch("/__matter_fixture_revoke",{method:"POST"});check(revoked.ok,"fixture revoke failed "+revoked.status+" "+(revoked.ok?"":await revoked.text()));
    const denied=await nativeFetch("/api/employees/"+fixture.botId+"/tasks/"+fixture.currentTask+"/matter-feed");check(denied.status===404||denied.status===403,"revoked holder can read");
    await wait(()=>!document.body.innerText.includes(fixture.currentGoal),"stale revoked UI");
  }else{
    await choose(fixture.otherActiveMatter);await wait(()=>contents().includes("当前没有已记录的进行中意图"),"invalid last intent revived");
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
  if(result.textContent!=="PASS")app?.unmount();
 }
})();
