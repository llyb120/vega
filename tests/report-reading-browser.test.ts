import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createServer} from 'vite';
import vue from '@vitejs/plugin-vue';
import {browserFixtureResult} from './browser-fixture-result';
test('real report history: accessible claim footnotes, unlinked conclusions, denied evidence, preserved raw, mobile width', {skip:process.env.VEGA_TEST_CHROME!=='1',timeout:150000},async()=>{
 const root=process.cwd();await mkdir(join(root,'.tmp'),{recursive:true}); const dir=await mkdtemp(join(root,'.tmp','report-reading-'));
 const server=await createServer({configFile:false,root,plugins:[vue()],server:{host:'127.0.0.1',port:0,watch:null},logLevel:'error'});
 try{
 const page='<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{background:#f7f8fa}main{height:100dvh;overflow:auto}#fixture{max-width:880px;margin:0 auto;padding:12px 10px;font-family:system-ui}#result{display:none}</style></head><body><main><div id="fixture"></div></main><pre id="result">pending</pre><script type="module" src="./scenario.js"></script></body></html>';
 await writeFile(join(dir,'index.html'),page);
 await writeFile(join(dir,'scenario.js'),await readFile(join(root,'tests/report-reading.browser-fixture.js')));
 await writeFile(join(dir,'report-reading-fixture.js'),await readFile(join(root,'tests/report-reading-fixture.js')));
 await server.listen(); const a=server.httpServer!.address() as {port:number};const base='http://127.0.0.1:'+a.port+'/'+dir.slice(root.length+1)+'/index.html';const bin=process.env.VEGA_CHROME_PATH||'chromium';
 const shotDir=process.env.VEGA_READING_SCREENSHOTS; if(shotDir)await mkdir(shotDir,{recursive:true});
 for(const w of [390,1280])for(const mode of process.env.VEGA_READING_RICH_SHOT==='1'?['rich-shot']:shotDir?['test','report','source','path']:['test']){
 const r=await browserFixtureResult(bin,base+'?mode='+mode,join(dir,w+'-'+mode),{width:w,height:w===390?844:770,timeoutMs:25000,...(shotDir&&mode!=='test'&&{screenshot:resolve(shotDir,`vega-reading-${w}-${mode}.png`)})});
 assert.equal(r,'PASS',w+'px '+mode);
 }
 }finally{await server.close();await rm(dir,{recursive:true,force:true});}
});