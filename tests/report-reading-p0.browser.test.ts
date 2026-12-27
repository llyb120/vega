import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {browserFixtureResult} from "./browser-fixture-result";
import {detail,lines} from "./report-reading-fixture.js";
import {frozenVersionDocument} from "../web/src/version-export.js";
import {buildResultHtmlDocument} from "../web/src/html-preview.js";

test("real exported report HTML shows labelled authored URLs, a distinct visible frozen short quote, and honest old/private limits",{
 skip:process.env.VEGA_TEST_CHROME!=="1",timeout:60000,
},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-p0-reading-"));t.after(()=>rm(dir,{force:true,recursive:true}));
 const url="https://www.sqlite.org/lang_transaction.html",api="https://docs.example.org/api/reference";
 const q="Synthetic source: the public price is 8 units.";
 const privateRaw="PRIVATE_ONLY_FIXTURE_TOKEN";
 const body=["## 查询结论","",lines[0],"","来源：`"+url+"`","原文短引："+q,"",
   "另一个报告所列页面：`"+api+"`","", "保留为代码：`https://127.0.0.1/private`、`https://www.sqlite.org/auth/token/private`、`https://www.sqlite.org/path?token=private`、`#记录123`","仍为代码：`https://internal.example.com/report`、`https://docs.example.org/reset-password/syntheticResetToken`、`https://docs.example.org/preview/html/hp-"+"b".repeat(32)+"`"].join("\n");
 const current={...detail,text:body,hostRequirementSources:detail.hostRequirementSources.map(r=>r.factId==="fact0"?{...r,evidenceText:q}:r)};
 const privateVersion={...current,hostRequirementSources:current.hostRequirementSources.map(r=>r.factId==="fact0"?{...r,evidenceText:privateRaw}:r)};
 const oldVersion={...current,id:"old-fixture",hostAcceptance:undefined,hostRequirementSources:[],hostRequirementClaims:[]};
 const docs={good:frozenVersionDocument(current,current),private:frozenVersionDocument(privateVersion,privateVersion),
  shared:frozenVersionDocument({...current,hostRequirementSources:[],hostRequirementClaims:[]},current),
  old:frozenVersionDocument(oldVersion,oldVersion),wrong:frozenVersionDocument(current,{...current,id:"not-this-version"})};
 const page=(mode:keyof typeof docs)=>{
  const exportInput=docs[mode];
  const html=buildResultHtmlDocument({...exportInput,title:"Vega 报告来源与依据",request:"原始提问中的代码：`"+url+"`"});
  const script=`<output id="result" style="position:fixed;left:-99999px">pending</output><script>
  (()=>{const out=document.getElementById("result");try{
   const mode=${JSON.stringify(mode)},main=document.querySelector("main"),links=[...main.querySelectorAll("a.report-inline-source")],refs=main.querySelector('[aria-label="参考依据"]');
   const check=(x,m)=>{if(!x)throw Error(m)};
   check(links.length===2,"the two complete public code URLs are sources");
   check(links.every(a=>a.innerText.includes("报告所列来源")&&a.innerText.includes("未核实")&&a.target==="_blank"&&a.rel.includes("noopener")),"source label and safe attributes");
   check(!main.querySelector('a[href*="127.0.0.1"],a[href*="/auth/token/"],a[href*="?token="],a[href*="internal.example.com"],a[href*="/reset-password/"],a[href*="/preview/html/hp-"]'),"private/sensitive URL not clickable");
   check(document.querySelector(".request code")?.textContent.includes(${JSON.stringify(url)})&&!document.querySelector(".request a.report-inline-source"),"ordinary request code unchanged");
   check(refs,"honest reference section");
   if(mode==="good"){
     const cite=main.querySelector('a[href="#vega-ref-1"]');check(cite&&refs.querySelector("#vega-ref-1"),"matching internal cite anchor");
     const item=refs.querySelector("#vega-ref-1");
     for(const piece of ["报告原句","出处类型","本版原文短引",${JSON.stringify(q)},"核验限制"])check(item.innerText.includes(piece),"missing "+piece);
     check(item.querySelector("blockquote")?.innerText===${JSON.stringify(q)},"exact visible short quote");
   }else{
     check(!refs.querySelector("blockquote")&&!refs.innerText.includes(${JSON.stringify(privateRaw)}),"no raw or later quote");
     check(/未核实|未独立核实/.test(refs.innerText),"honest missing verification");
   }
   check(!main.querySelector('a[href*="/proof?"],a[href*="pr-"]'),"not an API proof link");
   check(document.documentElement.scrollWidth<=innerWidth+1,"no horizontal overflow");
   out.textContent="PASS";
  }catch(e){out.textContent="FAIL: "+e.message;}})();
  </script>`;
  return html.replace("</body>",script+"</body>");
 };
 const server=createServer((req,res)=>{
   const mode=(req.url||"").slice(1) as keyof typeof docs;if(!Object.hasOwn(docs,mode)){res.statusCode=404;return res.end();}
   res.setHeader("Content-Type","text/html; charset=utf-8");res.setHeader("Content-Security-Policy","default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'");res.end(page(mode));
 });
 await new Promise<void>((ok,no)=>server.once("error",no).listen(0,"127.0.0.1",ok));
 t.after(async()=>{server.closeAllConnections();await new Promise<void>(ok=>server.close(()=>ok()));});
 const origin="http://127.0.0.1:"+(server.address() as {port:number}).port,chrome=process.env.VEGA_CHROME_PATH||"chromium";
 for(const [mode,width] of [["good",390],["good",1280],["private",390],["shared",390],["old",390],["wrong",390]] as const){
  const output=await browserFixtureResult(chrome,origin+"/"+mode,join(dir,mode+"-"+width),{width,height:width===390?844:820,timeoutMs:12000,
   ...(mode==="good"&&width===390&&process.env.VEGA_P0_SHOT&&{screenshot:process.env.VEGA_P0_SHOT})});
  assert.equal(output,"PASS",mode+" "+width);
 }
});
