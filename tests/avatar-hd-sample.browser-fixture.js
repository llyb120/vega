import {createVaporApp,nextTick} from "vue";
import App from "/web/src/App.vue";
import EmployeeSummonOverlay from "/web/src/EmployeeSummonOverlay.vue";
import "/web/src/style.css";
import {getMangaAnimPair,getMangaPortraitPair,getTintedMangaAnimCanvas,getTintedMangaPortraitCanvas} from "/web/src/avatar-assets.js";
import {getRoleClips} from "/web/src/pixel-avatar.js";
import {SERIES_CLIP_STORYBOARDS} from "/web/src/pixel-roles-series.js";
import {RECOVERED_AVATAR_SERIES} from "/shared/employee-avatar-series-data.ts";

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
  const hd=async role=>{
    const pair=await wait(()=>getMangaAnimPair(role),"actual HD sheet and mask loaded");
    const portrait=await wait(()=>getMangaPortraitPair(role),"actual HD portrait mask loaded");
    check(pair.baseImg.naturalWidth===768&&pair.baseImg.naturalHeight===576&&pair.maskImg.naturalWidth===768&&pair.maskImg.naturalHeight===576&&pair.cellSize===192,"actual decoded 192px cells, not upscaled 96");
    check(portrait.baseImg.naturalWidth===256&&portrait.maskImg.naturalWidth===256,"actual 256px portrait mask");
    const blue=getTintedMangaAnimCanvas(role,"#3878fb"),teal=getTintedMangaAnimCanvas(role,"#0fb4a3");
    check(blue&&teal&&blue.width===768&&blue.height===576,"actual tinted HD sheets");
    const a=blue.getContext("2d").getImageData(0,0,768,576).data,b=teal.getContext("2d").getImageData(0,0,768,576).data;
    let different=0;for(let i=0;i<a.length;i+=4){check(a[i+3]===b[i+3],"theme preserves identical alpha");if(a[i]!==b[i]||a[i+1]!==b[i+1]||a[i+2]!==b[i+2])different++;}
    check(different>1000&&different<768*576*.40,"actual source garment only, not a whole-frame tint");
    check(getTintedMangaPortraitCanvas(role,"#3878fb")?.width===256,"actual original 256px portrait recolor");
    for(let frame=0;frame<12;frame++){
      let visible=0,changed=0;const x0=(frame%4)*192,y0=Math.floor(frame/4)*192;
      for(let y=y0;y<y0+192;y++)for(let x=x0;x<x0+192;x++){
        const i=(y*768+x)*4;if(a[i+3]<128)continue;visible++;
        if(a[i]!==b[i]||a[i+1]!==b[i+1]||a[i+2]!==b[i+2])changed++;
      }
      check(visible>=192*192*.03&&changed>=Math.max(20,visible*.008)&&changed<=visible*.85,"real individual HD frame has art and meaningful color "+role+":"+frame);
    }
  };
  if(scenario.startsWith("assets-")){
    const collection=RECOVERED_AVATAR_SERIES.find(x=>x.id===scenario.slice(7));
    check(collection?.roles.length===20,"exact recovered collection");
    const requests=()=>performance.getEntriesByType("resource").filter(x=>x.name.includes("/avatars/manga/"));
    check(requests().length===0,"import/catalog does not eagerly load artwork");
    for(const role of collection.roles){
      await hd(role.id);
      const clips=getRoleClips(role.id);
      check(clips.length===5&&clips.every((clip,i)=>clip.name===role.actions[i]&&SERIES_CLIP_STORYBOARDS[clip.id].length===4),"native original action names/storyboards "+role.id);
      check(requests().every(x=>collection.roles.some(r=>x.name.includes("/"+r.id+"_"))),"no other collection pulled into this page");
    }
    const seen=new Set(requests().map(x=>new URL(x.name).pathname));
    check(!window.__avatarResourceTimingFull,"complete real browser resource evidence, no overflow");
    const exact=collection.roles.flatMap(role=>["portrait","portrait_mask","anim","anim_mask"].map(suffix=>"/avatars/manga/"+role.id+"_"+suffix+".webp"));
    check(seen.size===80&&exact.every(url=>seen.has(url)),"80 exact distinct actual same-series asset requests (observed="+seen.size+")");
    result.textContent="PASS";return;
  }
  if(scenario.startsWith("summon-")){
    const spec=({ "summon-travel":[f.travel,"seedkeeper","种子保管员","世界终末旅行团",3,7], "summon-lab":[f.chatBot,"capy","水豚博士","不正常动物研究所",1,8], "summon-summer":[f.summer,"paperwing","纸飞机少年","童年时光",4,11],
      "summon-airwave":[f.reconstructed.airwave,"airwave","电台守夜人","世界终末旅行团",3,6],
      "summon-lantern":[f.reconstructed.lantern,"lantern","灯塔守望者","世界终末旅行团",1,8],
      "summon-boss":[f.reconstructed.boss,"boss","资本家猫咪","不正常动物研究所",3,7],
      "summon-arcade":[f.reconstructed.arcade,"arcade","游戏厅霸主","童年时光",3,7],
      "summon-netcafe":[f.reconstructed.netcafe,"netcafe","网吧战神","童年时光",2,6] })[scenario];
    const [id,role,name,series,heroClip,heroFrame]=spec;
    const profile=await (await fetch("/api/employees/"+id,{headers})).json();
    check(profile.avatar.startsWith("pixel:"+role+":"),"actual persisted role used for summon");
    app=createVaporApp(EmployeeSummonOverlay,{employee:profile});
    app.config.errorHandler=e=>errs.push(String(e));app.mount("#app");
    q(".skip-btn")?.click();
    await wait(()=>q(".hero-name")?.textContent.includes(name),"new citizen reveal");
    check(q(".constellation-tag")?.textContent.includes(series),"actual original series only");
    const clips=getRoleClips(role),actions=all(".wish-clip-pill");
    check(actions.length===5&&clips.length===5&&actions.every((button,i)=>button.textContent===clips[i].name),"exact original five clip names preserved");
    const canvas=await wait(()=>q(".avatar-frame canvas[data-role="+role+"]"),"real large canvas");
    await hd(role);
    check(canvas.getBoundingClientRect().width>=140&&canvas.width>=140,"large real canvas");
    for(let i=0;i<5;i++){
      actions[i].click();await wait(()=>actions[i].getAttribute("aria-pressed")==="true"&&canvas.dataset.clip===clips[i].id,"exact actual clip "+clips[i].id);
      const frame=canvas.dataset.frame;
      await wait(()=>canvas.dataset.frame!==frame&&SERIES_CLIP_STORYBOARDS[clips[i].id].includes(Number(canvas.dataset.frame)),"native animation frame advances "+clips[i].name);
      check(SERIES_CLIP_STORYBOARDS[clips[i].id].includes(Number(canvas.dataset.frame)),"actual frame belongs to original storyboard");
    }
    if(heroClip===4)actions[4].click();
    if(actions[heroClip].getAttribute("aria-pressed")!=="true")actions[heroClip].click();
    await wait(()=>canvas.dataset.clip===clips[heroClip].id&&Number(canvas.dataset.frame)===heroFrame,"native large sample frame "+heroFrame,18000);
    check(canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data.some(x=>x!==0),"actual rendered pixels");
    check(!errs.length,"no Vue errors");
    result.textContent="PASS";return;
  }
  const id=scenario==="chat"?f.chatBot:scenario==="small-travel"?f.travel:scenario==="small-summer"?f.summer:f[scenario];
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
  if(scenario.startsWith("small-")){
    const role=scenario==="small-travel"?"seedkeeper":"paperwing";
    await wait(()=>avatar()?.dataset.role===role,"actual small high-resolution character");
    await hd(role);
    check(avatar().getBoundingClientRect().width<=100,"actual small avatar geometry");
    await move(1);picker.scrollIntoView({block:"start"});
    result.textContent="PASS";return;
  }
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
    check(all(".clip-pill").length===5,"exact role action menu");await hd(role);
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
