// Renders the identical synthetic H3/SQLite fixture using its actual server,
// native browser auth and the unmodified production App. No request is mocked.
import {join} from "node:path";
import type {RequestListener} from "node:http";
import assert from "node:assert/strict";
import vue from "@vitejs/plugin-vue";
import {createServer} from "vite";
import {browserFixtureResult} from "./browser-fixture-result";
export async function verifyLinkedMatterApp({dir,origin,fixture,attach}:{dir:string;origin:string;fixture:Record<string,unknown>;attach:(hook?:RequestListener)=>void}){
  const root=process.cwd(),vite=await createServer({configFile:false,root,logLevel:"error",plugins:[vue()],server:{host:"127.0.0.1",middlewareMode:true,hmr:false,watch:null,fs:{allow:[root,join(root,"..")]}}});
  attach((req,res)=>{
    if(req.url?.startsWith("/__linked-matter")){
      res.setHeader("Content-Type","text/html; charset=utf-8");res.end('<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="app"></div><output id="result" style="position:fixed;left:-9999px">pending</output><script>window.__linked='+JSON.stringify(fixture).replace(/</g,"\\u003c")+'</script><script type="module" src="/tests/linked-matter-app.js"></script>');return;
    }
    vite.middlewares(req,res);
  });
  try{
    for(const [width,role] of [[390,"owner"],[1280,"owner"],[390,"viewer"]] as const){
      const result=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",origin+"/__linked-matter?role="+role,join(dir,"linked-profile-"+role+"-"+width),{
        width,height:860,timeoutMs:36000,...(process.env.VEGA_LINKED_MATTER_SHOTS&&{screenshot:join(process.env.VEGA_LINKED_MATTER_SHOTS,width+"-"+role+".png")})});
      assert.equal(result,"PASS",role+" "+width+" "+result);
    }
  }finally{attach();await vite.close();}
}
