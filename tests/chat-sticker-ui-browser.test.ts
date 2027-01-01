import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";

test("real Vue chat sticker fallback reloads the next message and never loops on failure", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 80000,
}, async () => {
  const root = process.cwd(), tmp = join(root, ".tmp");
  await mkdir(tmp,{recursive:true});
  const dir = await mkdtemp(join(tmp,"sticker-ui-"));
  const requests: string[] = [];
  const server = await createServer({
    configFile:false, root, publicDir:join(root,"web/public"),
    define:{__VEGA_BUILD_VERSION__:JSON.stringify("fixture"),__VEGA_BUILD_TIME__:JSON.stringify("fixture")},
    plugins:[vue(),{name:"sticker-load-failure",configureServer(s) {
      s.middlewares.use((req,res,next) => {
        const url=req.url?.split("?")[0] || "";
        if (!url.startsWith("/avatars/stickers/")) return next();
        requests.push(url);
        if (url.endsWith("/coder-hug.webp") || url.endsWith("/coder-cozy.webp") || url.endsWith("/coder-cry.webp")) {
          setTimeout(()=>{res.statusCode=404;res.setHeader("cache-control","no-store");res.end("not found");},80);
        } else next();
      });
    }}], optimizeDeps:{include:["vue"]}, server:{host:"127.0.0.1",port:0,watch:null}, logLevel:"error",
  });
  try {
    await writeFile(join(dir,"index.html"),'<meta charset="utf-8"><meta name="viewport" content="width=device-width"><div id="app"></div><pre id="result">pending</pre><script type="module" src="./fixture.js"></script>');
    await writeFile(join(dir,"fixture.js"),`
      import {createApp,h,reactive,nextTick,vaporInteropPlugin} from 'vue';
      import ChatMessage from '/web/src/ChatMessage.vue';
      const out=document.querySelector('#result');
      const check=(cond,error)=>{if(!cond)throw Error(error)};
      const wait=async(fn,error)=>{for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,20));}throw Error(error)};
      const row=(seq,kind,variant)=>({role:'assistant',seq,at:seq,text:'正常回复',sticker:{role:'coder',kind,...(variant?{variant}:{})}});
      const restored=sessionStorage.getItem('standalone-sticker');
      const data=reactive({message:restored?JSON.parse(restored):row(1,'thanks','hug'),groupId:''});
      const app=createApp({render:()=>h(ChatMessage,{...data,name:'bot',employeeId:'e1'})}).use(vaporInteropPlugin);
      const img=()=>document.querySelector('.chat-sticker');
      const src=()=>img()?.getAttribute('src');
      try {
        app.mount('#app');await nextTick();
        if(restored){
          await wait(()=>src()==='/avatars/stickers/coder-cheer.webp'&&img()?.naturalWidth===256,'standalone image missing after reload');
          check(document.querySelectorAll('.chat-sticker').length===1&&!document.querySelector('.chat-bubble'),'reload must show exactly one image without an empty bubble');
          out.textContent='ok';
        }else{
        check(src()==='/avatars/stickers/coder-hug.webp','variant initial source');
        await wait(()=>src()==='/avatars/stickers/coder-thanks.webp'&&img()?.naturalWidth===256,'legacy fallback did not decode');
        check(img().alt.includes('比心'),'alt describes fallback, not missing art');
        data.message={...row(2,'thanks','hug'),text:''};await nextTick();
        check(src()==='/avatars/stickers/coder-hug.webp','failure from previous message leaked');
        check(!document.querySelector('.chat-bubble'),'sticker alone should not produce an empty text bubble');
        await wait(()=>src()==='/avatars/stickers/coder-thanks.webp'&&img()?.naturalWidth===256,'second fallback did not decode');
        data.message={...row(3,'cozy','cry'),text:''};await nextTick();
        check(src()==='/avatars/stickers/coder-cry.webp','cry misclassified');
        await wait(()=>!img(),'both failed should hide without looping');
        check(document.querySelector('.chat-sticker-label')?.textContent.includes('哭哭'),'standalone art failure needs a visible description');
        data.message=row(4,'thanks');await nextTick();
        await wait(()=>src()==='/avatars/stickers/coder-thanks.webp'&&img()?.naturalWidth===256,'old history did not decode');
        data.groupId='g';await nextTick();check(!img(),'group must not show sticker');
        data.groupId='';data.message={...row(5,'cheer'),error:true};await nextTick();check(!img(),'error must not show sticker');
        if (${process.env.VEGA_TEST_STICKER_ART === "1"}) {
          data.message=row(6,'cheer','proud');await nextTick();
          await wait(()=>src()==='/avatars/stickers/coder-proud.webp'&&img()?.naturalWidth===256,'new proud art did not decode');
          check(img().alt.includes('得意'),'exact variant label');
          data.message={...row(7,'cozy','think'),sticker:{role:'doctor',kind:'cozy',variant:'think'}};
          await nextTick();
          await wait(()=>src()==='/avatars/stickers/doctor-think.webp'&&img()?.naturalWidth===256,'new doctor art did not decode');
          check(img().alt.includes('思考'),'exact doctor variant label');
        }
        sessionStorage.setItem('standalone-sticker',JSON.stringify({...row(8,'cheer'),text:''}));
        location.reload();
        }
      } catch(error){out.textContent=error.stack||String(error)}
      finally{app.unmount()}
    `);
    await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    const {stdout}=await promisify(execFile)(process.env.VEGA_CHROME_PATH || "google-chrome", [
      "--headless=new","--no-first-run","--no-sandbox","--disable-gpu","--window-size=390,844",
      "--user-data-dir="+join(dir,"profile"),"--virtual-time-budget=12000","--dump-dom",
      `http://127.0.0.1:${address.port}/.tmp/${basename(dir)}/index.html`,
    ],{timeout:60000,maxBuffer:4<<20});
    const report=stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
    assert.equal(report,"ok",report);
    assert.equal(requests.filter(x=>x.endsWith("/coder-cry.webp")).length,1);
    assert.equal(requests.filter(x=>x.endsWith("/coder-cozy.webp")).length,1);
  } finally {
    await server.close();
    await rm(dir,{force:true,recursive:true,maxRetries:4,retryDelay:100});
  }
});
