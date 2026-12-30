import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {runGlob} from "../server/core/code-search";
import {runPolaris} from "../server/core/polaris";
import {runCase} from "./polaris-nova-parity.fixture";
import {readPolarisSource} from "../shared/polaris-source.mjs";
test("Polaris bounded source read: exact bytes, unchanged cache, no outside target or symlink",async()=>{
  const base=await fs.mkdtemp(join(tmpdir(),"polaris-source-"));
  try{
    const root=join(base,"root"),other=join(base,"other");await fs.mkdir(root);await fs.mkdir(other);
    const file=join(root,"exact.ts"),foreign=join(other,"foreign.ts");
    await fs.writeFile(file,"original α\r\n");await fs.writeFile(foreign,"private synthetic sentinel");
    const first=await readPolarisSource(root,file,100,null);assert.equal(first.data?.toString(),"original α\r\n");
    const cached=await readPolarisSource(root,file,100,first.meta);assert.equal(cached.unchanged,true);assert.equal(cached.data,undefined);
    await fs.writeFile(file,"changed synthetic source");
    const changed=await readPolarisSource(root,file,100,first.meta);assert.equal(changed.data?.toString(),"changed synthetic source");
    await assert.rejects(readPolarisSource(root,foreign,100,null),/outside/);
    await assert.rejects(readPolarisSource(root,file,1,null),/budget/);
    await assert.rejects(readPolarisSource(root,root,100,null));
    if(process.platform!=="win32"){
      await fs.symlink(foreign,join(root,"link.ts"));await fs.symlink(other,join(root,"linkdir"));
      await assert.rejects(readPolarisSource(root,join(root,"link.ts"),100,null),/symlink/);
      await assert.rejects(readPolarisSource(root,join(root,"linkdir","foreign.ts"),100,null),/symlink/);
      // Match the same rejection without probing a foreign missing child.
      await assert.rejects(readPolarisSource(root,join(root,"linkdir","absent.ts"),100,null),/symlink/);
      if(process.platform==="linux"){
        await fs.chmod(other,0);
        try{await assert.rejects(readPolarisSource(root,join(root,"linkdir","foreign.ts"),100,null),/symlink/);}
        finally{await fs.chmod(other,0o700);}
      }
    }
  }finally{await fs.rm(base,{recursive:true,force:true});}
});

test("NUL-framed native catalog cannot admit an ignored synthetic file through a newline filename",async()=>{
  if(process.platform==="win32")return;
  const root=await fs.mkdtemp(join(tmpdir(),"polaris-null-catalog-"));
  try{
    await fs.writeFile(join(root,".ignore"),"hidden.ts\n");
    await fs.writeFile(join(root,"entry.ts"),"import {hidden} from './hidden';\nexport function entry(){\n return hidden();\n}\n");
    await fs.writeFile(join(root,"hidden.ts"),"export function hidden(){ return 'IGNORED_SYNTHETIC_NONCE'; }\n");
    await fs.writeFile(join(root,"phantom\nhidden.ts"),"not a source binding");
    const result=await runGlob({cwd:root,path:root,maxResults:100,recordCatalog:true,signal:new AbortController().signal});
    assert.equal(result.nativeCatalog,undefined);assert(!result.files.includes(join(root,"hidden.ts")));
    await assert.rejects(runGlob({cwd:root,path:root,maxResults:100,requireCompleteNative:true,signal:new AbortController().signal}));
    const out=await runCase(runPolaris,{name:"null catalog",task:"inspect chosen entry flow",files:{},select:[{file:"entry.ts",symbols:["entry"]}]},root);
    assert(!out.content.includes("IGNORED_SYNTHETIC_NONCE"));assert(!out.reads.some(x=>x.file==="hidden.ts"));
  }finally{await fs.rm(root,{recursive:true,force:true});}
});
