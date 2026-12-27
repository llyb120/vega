import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createServer} from 'vite';
import vue from '@vitejs/plugin-vue';
import {browserFixtureResult} from './browser-fixture-result';
test('real chat shortcut HTML preview/download/PDF use the exact frozen version, preserve limitations, and cancel scope races at desktop and mobile widths', {skip:process.env.VEGA_TEST_CHROME!=='1',timeout:150000},async()=>{
 const root=process.cwd();await mkdir(join(root,'.tmp'),{recursive:true});const dir=await mkdtemp(join(root,'.tmp','chat-export-reading-'));
 const server=await createServer({configFile:false,root,plugins:[vue()],server:{host:'127.0.0.1',port:0,watch:null},logLevel:'error'});
 try{
  await writeFile(join(dir,'index.html'),'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}#result{display:none}</style></head><body><div id="fixture"></div><pre id="result">pending</pre><script type="module" src="./scenario.js"></script></body></html>');
  await writeFile(join(dir,'scenario.js'),await readFile(join(root,'tests/chat-export-reading.browser-fixture.js')));
  for(const f of ['chat-export-reading-fixture.js','report-reading-fixture.js'])await writeFile(join(dir,f),await readFile(join(root,'tests',f)));
  await server.listen();const a=server.httpServer!.address() as {port:number};const url='http://127.0.0.1:'+a.port+'/'+dir.slice(root.length+1)+'/index.html';
  const shots=process.env.VEGA_CHAT_EXPORT_SCREENSHOTS;if(shots)await mkdir(shots,{recursive:true});
  for(const width of [390,1280])for(const mode of shots?['test','screenshot']:['test']){
   assert.equal(await browserFixtureResult(process.env.VEGA_CHROME_PATH||'chromium',url+'?mode='+mode,join(dir,width+'-'+mode),{width,height:width===390?844:770,timeoutMs:30000,...(shots&&mode==='screenshot'&&{screenshot:resolve(shots,'chat-reading-'+width+'.png')})}),'PASS',width+'px '+mode);
  }
 }finally{await server.close();await rm(dir,{recursive:true,force:true});}
});
