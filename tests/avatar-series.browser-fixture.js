import {createVaporApp,nextTick} from "vue";
import App from "/web/src/App.vue";
import EmployeeSummonOverlay from "/web/src/EmployeeSummonOverlay.vue";
import {getMangaAnimPair,hasMangaAnimReady} from "/web/src/avatar-assets.js";
import {getPixelSprite} from "/web/src/pixel-avatar.js";
import "/web/src/style.css";

const f=window.__avatarFixture,scenario=new URL(location.href).searchParams.get("scenario"),result=document.querySelector("#result");
const q=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)],errs=[];
let app;
const check=(ok,label)=>{if(!ok)throw Error(label+"; "+document.body.innerText.slice(0,650)+"; "+errs.join(";"))};
async function wait(fn,label,ms=12000){
  const end=Date.now()+ms;
  while(Date.now()<end){await nextTick();const val=fn();if(val)return val;await new Promise(r=>setTimeout(r,35))}
  throw Error(label+"; "+document.body.innerText.slice(0,650)+"; "+errs.join(";"));
}
const button=(selector,text)=>all(selector).find(b=>b.textContent.trim()===text);
const avatar=()=>q(".avatar-current .pixel-avatar");
const move=async(clip)=>{
  const btn=all(".clip-pill")[clip];btn.click();
  await wait(()=>btn.getAttribute("aria-pressed")==="true"&&avatar()?.dataset.clip!=="idle","explicit action selected");
  const first=avatar().dataset.frame;
  await wait(()=>avatar()?.dataset.frame!==first,"native animated frame advances");
};
(async()=>{try{
  const login=await fetch("/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username:"avatar-owner",password:f.password})});
  check(login.ok,"actual login failed");
  const data=await login.json(),headers={"X-CSRF-Token":data.csrfToken};
  if(scenario==="summon"||scenario==="summon-stale-frame"){
    const profile=await (await fetch("/api/employees/"+f.chatBot,{headers})).json();
    check(profile.avatar==="pixel:capy:blue","actual persisted role used for summon");
    const staleFrame=scenario==="summon-stale-frame";
    let staleGate,phaseObserver,regressed=false,skipped=false;
    if(staleFrame){
      staleGate=Promise.withResolvers();
      // Queue BEFORE mounting the product animator. A real 260ms earlier
      // callback makes its shared RAF timestamp older than the user's skip.
      // No fake time or forced Vue state; the old component really rewound.
      requestAnimationFrame(async frameNow=>{
        try{
          const started=performance.now();while(performance.now()-started<260){}
          check(performance.now()-frameNow>120,"real stale animation frame was not exercised");
          const overlay=q(".summon-overlay");
          phaseObserver=new MutationObserver(()=>{if(skipped&&!overlay.classList.contains("phase-reveal"))regressed=true;});
          phaseObserver.observe(overlay,{attributes:true,attributeFilter:["class"]});
          q(".skip-btn")?.click();await nextTick();
          check(overlay.classList.contains("phase-reveal"),"actual skip reveals citizen in the stale frame");
          skipped=true;staleGate.resolve();
        }catch(e){staleGate.reject(e);}
      });
    }
    app=createVaporApp(EmployeeSummonOverlay,{employee:profile});
    app.config.errorHandler=e=>errs.push(String(e));app.mount("#app");
    if(staleGate)await staleGate.promise;else q(".skip-btn")?.click();
    await wait(()=>q(".hero-name")?.textContent.includes("水豚博士"),"new citizen reveal");
    check(q(".constellation-tag")?.textContent.includes("不正常动物研究所"),"actual series shown, no fabricated constellation");
    check(all(".wish-clip-pill").length===5,"five exact new clips");
    const action=all(".wish-clip-pill")[2],expected=getPixelSprite("capy").animations[2];
    check(expected.id==="capy_think"&&expected.name==="橘子会往哪掉","actual selected capy storyboard");
    const expectedFrames=[6,3,4,1];
    const nativeDraw=CanvasRenderingContext2D.prototype.drawImage,painted=[];
    let canvas,decoded=false;
    // The DOM data-frame counter also changes while only the portrait or
    // loading backdrop is shown. Observe actual 192px sprite-cell blits from
    // the decoded/tinted 768x576 sheet, and read real source/destination pixels.
    const fingerprint=pixels=>{
      let hash=2166136261,visible=0;
      for(let i=0;i<pixels.length;i++){
        hash=Math.imul(hash^pixels[i],16777619);
        if(i%4===3&&pixels[i]>0)visible++;
      }
      return {hash:hash>>>0,visible};
    };
    CanvasRenderingContext2D.prototype.drawImage=function(image,...args){
      const returned=nativeDraw.call(this,image,...args);
      if(decoded&&this.canvas===canvas&&canvas.isConnected&&canvas.dataset.clip===expected.id&&
        args.length===8&&image instanceof HTMLCanvasElement&&image.width===768&&image.height===576&&args[2]===192&&args[3]===192){
        const [sx,sy]=args,frame=sy/192*4+sx/192;
        if(Number.isInteger(sx/192)&&Number.isInteger(sy/192)&&expectedFrames.includes(frame)&&painted.at(-1)?.frame!==frame){
          const source=fingerprint(image.getContext("2d").getImageData(sx,sy,192,192).data);
          const target=fingerprint(this.getImageData(0,0,canvas.width,canvas.height).data);
          painted.push({frame,source,target});
        }
      }
      return returned;
    };
    try{
      action.click();
      canvas=await wait(()=>q(".avatar-frame canvas[data-role=capy]"),"actual large animated canvas");
      check(canvas.getBoundingClientRect().width>=140,"actual large preview");
      const currentCanvas=()=>{
        check(canvas.isConnected&&q(".avatar-frame canvas[data-role=capy]")===canvas&&!regressed,"explicit skip must not rewind reveal or replace the selected live canvas");
        return canvas;
      };
      await wait(()=>currentCanvas().dataset.clip===expected.id&&canvas.hasAttribute("data-playing"),"actual selected large clip activates");
      await wait(()=>{
        currentCanvas();
        if(!hasMangaAnimReady("capy"))return false;
        const pair=getMangaAnimPair("capy");
        return pair?.cellSize===192&&pair.baseImg?.naturalWidth===768&&pair.baseImg.naturalHeight===576&&
          pair.maskImg?.naturalWidth===768&&pair.maskImg.naturalHeight===576;
      },"actual large HD sheet and recolor mask both decoded");
      decoded=true;
      await wait(()=>{
        currentCanvas();
        const good=painted.filter(v=>v.source.visible>0&&v.target.visible>0);
        return new Set(good.map(v=>v.frame)).size>=2&&new Set(good.map(v=>v.source.hash)).size>=2&&new Set(good.map(v=>v.target.hash)).size>=2;
      },"actual large selected HD storyboard advances through two distinct rendered source and display frames");
      check(canvas.width>=140&&canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data.some(x=>x!==0),"large canvas renders real pixels");
      check(errs.length===0,"no Vue errors during large avatar playback");
    }finally{
      CanvasRenderingContext2D.prototype.drawImage=nativeDraw;phaseObserver?.disconnect();
    }
    if(!staleFrame){
      // Resetting the elapsed floor for an intentional replay must still work:
      // two real frames later, the new cinematic is not instantly completed.
      button(".wish-ghost-btn","再看一遍").click();
      await wait(()=>q(".summon-overlay")?.classList.contains("phase-descent")&&q(".skip-btn"),"intentional replay restarts descent");
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      check(!q(".summon-overlay")?.classList.contains("phase-reveal")&&q(".skip-btn"),"intentional replay must reset the monotonic elapsed floor");
      q(".skip-btn").click();
      await wait(()=>{const fresh=q(".avatar-frame canvas[data-role=capy]");return fresh&&fresh!==canvas&&fresh.hasAttribute("data-playing")},"replay reveals a fresh animated canvas");
    }
    result.textContent="PASS";return;
  }
  const id=scenario==="chat"?f.chatBot:f[scenario];
  history.replaceState(null,"","/employees/"+encodeURIComponent(id)+"/chat");
  app=createVaporApp(App);app.config.errorHandler=e=>errs.push(String(e));app.mount("#app");
  await wait(()=>q('[aria-label="热心市民的更多操作"]'),"real App employee workspace opens");
  if(scenario==="chat"){
    const sticker=await wait(()=>all("img.chat-sticker").find(img=>img.src.endsWith("/capy-comfort.webp")&&img.naturalWidth===256),"persisted native automatic sticker decodes in chat");
    check(sticker.alt.includes("水豚博士"),"exact new role");
    check(!document.body.innerText.includes("[[rx:"),"control marker hidden");
    sticker.scrollIntoView({block:"center"});result.textContent="PASS";return;
  }
  const openSettings=async()=>{
    q('[aria-label="热心市民的更多操作"]').click();
    const b=await wait(()=>button(".popover-panel button","热心市民设置"),"actual setting button");
    b.click();
    const picker=await wait(()=>q(".avatar-picker")?.getClientRects().length&&q(".avatar-picker"),"actual settings picker");
    picker.scrollIntoView({block:"start"});return picker;
  };
  let picker=await openSettings();
  const series=["基础系列","世界终末旅行团","不正常动物研究所","童年时光"];
  check(all(".series-tab").map(b=>b.querySelector(".series-name").textContent).join("|")===series.join("|"),"exact series labels and order");
  check(all(".role-card").length===20 && avatar()?.dataset.role==="coder","old base role retained");
  check(!q(".sticker-grid"),"stickers load only when requested");
  const state=async()=>await (await fetch("/api/employees/"+id,{headers})).json();
  const choose=async(seriesName,name,role)=>{
    button(".series-tab",seriesName).click();await wait(()=>all(".role-card").length===20&&q(".role-grid").getAttribute("aria-label").includes(seriesName),"series has exactly twenty roles");
    check(all(".gender-tab .tab-count").map(e=>e.textContent).join(",")==="20,10,10","series-local gender counts");
    all(".gender-tab")[1].click();await wait(()=>all(".role-card").length===10,"female filter");
    all(".gender-tab")[0].click();await wait(()=>all(".role-card").length===20,"clear gender filter");
    q('[aria-label="使用'+name+'头像"]').click();
    await wait(()=>avatar()?.dataset.role===role&&q(".role-card.selected")?.getAttribute("aria-label").includes(name),"role chosen");
    // Do not accept an optimistic display as proof of persistence.
    for(let i=0;i<80;i++){
      if((await state()).avatar==="pixel:"+role+":blue")break;
      if(i===79)throw Error("native API did not persist "+role);
      await new Promise(r=>setTimeout(r,30));
    }
    check(all(".clip-pill").length===5,"exact role action menu");
  };
  // Browsing a series must not save, and the base default must retain its identity.
  button(".series-tab",series[1]).click();await wait(()=>q(".role-grid")?.getAttribute("aria-label").includes(series[1]),"travel browse");
  check((await state()).avatar==="pixel:coder:blue"&&avatar()?.dataset.role==="coder","browse does not save");
  await choose(series[1],"种子保管员","seedkeeper");
  await move(1);
  await choose(series[3],"纸飞机少年","paperwing");
  await move(1);
  await choose(series[2],"水豚博士","capy");
  check(all(".swatch").length===12,"all existing colors retain");
  const colors=all(".swatch"), teal=colors.find(b=>b.getAttribute("aria-label")==="使用青色");
  teal.click();await wait(()=>avatar()?.dataset.color==="#0fb4a3","real recolor");
  // Wait for the actual write and then restore the chosen blue before screenshot.
  for(let i=0;i<80;i++){if((await state()).avatar==="pixel:capy:teal")break;if(i===79)throw Error("teal not persisted");await new Promise(r=>setTimeout(r,30))}
  q('[aria-label="使用蓝色"]').click();await wait(()=>avatar()?.dataset.color==="#3878fb","restore blue");
  for(let i=0;i<80;i++){if((await state()).avatar==="pixel:capy:blue")break;if(i===79)throw Error("blue not persisted");await new Promise(r=>setTimeout(r,30))}
  // Full remount invokes real App initial read (no stale optimistic selection).
  app.unmount();history.replaceState(null,"","/employees/"+encodeURIComponent(id)+"/settings");
  app=createVaporApp(App);app.config.errorHandler=e=>errs.push(String(e));app.mount("#app");
  picker=await wait(()=>q(".avatar-picker")?.getClientRects().length&&q(".avatar-picker"),"reload actual saved settings");
  check(avatar()?.dataset.role==="capy"&&q(".series-tab[aria-pressed=true]").textContent.includes(series[2]),"saved current series restored");
  q(".sticker-toggle").click();
  await wait(()=>all(".sticker-grid img").length===20,"20 preview images");
  check(getComputedStyle(q(".sticker-grid")).gridTemplateColumns.split(" ").length===6,"original approved six sticker columns");
  for(const img of all(".sticker-grid img")){
    img.scrollIntoView({block:"nearest"});await wait(()=>img.naturalWidth===256,"exact original sticker "+img.alt);
    check(img.getAttribute("src").startsWith("/avatars/stickers/capy-"),"all selected citizen sticker paths");
  }
  q(".sticker-grid").scrollTop=0;
  picker.scrollIntoView({block:"start"});
  const bound=picker.getBoundingClientRect();
  check(bound.left>=-1&&bound.right<=innerWidth+1,"picker viewport width");
  for(const el of all(".series-tab,.role-card,.sticker-preview,.color-row,.gender-tabs")){
    const b=el.getBoundingClientRect();check(b.left>=bound.left-1&&b.right<=bound.right+1&&el.scrollWidth<=el.clientWidth+2,"overflow "+el.className);
  }
  await move(1);
  check(errs.length===0,"no Vue errors");
  result.textContent="PASS";
}catch(err){result.textContent=String(err.stack||err)}})();
