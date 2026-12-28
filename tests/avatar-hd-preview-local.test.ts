import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile,mkdir,mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import type {AddressInfo} from "node:net";
import {browserFixtureResult} from "./browser-fixture-result";
test("independent offline HTML compares the same original 15 storyboard timelines and real color pixels",{
  skip:process.env.VEGA_TEST_CHROME!=="1"||!process.env.VEGA_HD_PREVIEW_FILE,timeout:45000
},async t=>{
 const src=await readFile(process.env.VEGA_HD_PREVIEW_FILE!,"utf8");
 const probe=`<output id="result" style="position:fixed;left:-9999px">pending</output><script>
 const wait=async(f,msg)=>{let end=Date.now()+8000;while(Date.now()<end){if(f())return;await new Promise(r=>setTimeout(r,30))}throw Error(msg)};
 const check=(c,msg)=>{if(!c)throw Error(msg)};
 (async()=>{try {
 let d=JSON.parse(document.querySelector('#asset-data').textContent),q=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)];
 await wait(()=>window.__previewFrame?.hd===768&&window.__previewFrame.old===384,'both real sizes decoded');
 for(let r=0;r<3;r++){
   all('#roles button')[r].click();
   await wait(()=>window.__previewFrame?.role===d.roles[r].id,'role selected');
   check(all('#clips button').length===5,'five original roles');
   for(let i=0;i<5;i++){
     const clip=d.roles[r].clips[i];all('#clips button')[i].click();
     const bar=q('#progress');bar.value='570';bar.dispatchEvent(new Event('input'));
     await wait(()=>window.__previewFrame?.role===d.roles[r].id&&window.__previewFrame.clip===clip.id&&window.__previewFrame.frame===clip.board[2],'exact original storyboard: '+clip.id);
   }
   let old=q('#hd').toDataURL(),sw=all('.swatch').find(b=>b.dataset.hex==='#3878fb');sw.click();
   await wait(()=>q('#hd').toDataURL()!==old||d.roles[r].color==='blue','actual old/new theme recolor');
   check(q('#old').toDataURL()!==q('#hd').toDataURL(),'old and new remain separate images');
 }
 check(document.documentElement.scrollWidth<=innerWidth+1,'no horizontal overflow');
 q('#result').textContent='PASS';
 }catch(e){document.querySelector('#result').textContent=String(e.stack||e)}})();
 </script>`;
 const html=src.replace("</body>",probe+"</body>");
 const server=createServer((req,res)=>{res.setHeader("Content-Type","text/html; charset=utf-8");res.end(html)});
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 t.after(()=>new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve())));
 const tmp=join(process.cwd(),".tmp");await mkdir(tmp,{recursive:true});const dir=await mkdtemp(join(tmp,"avatar-hd-preview-"));t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
 const url="http://127.0.0.1:"+(server.address() as AddressInfo).port;
 for(const width of [390,1280]){
   const result=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",url,join(dir,"profile-"+width),{width,height:850,timeoutMs:20000});
   assert.equal(result,"PASS",width+": "+result);
 }
});
