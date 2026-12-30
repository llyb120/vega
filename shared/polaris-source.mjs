import * as fs from "node:fs/promises";
import {constants} from "node:fs";
import {isAbsolute,relative,resolve,sep} from "node:path";

/** Bounded, file-handle based source read under the explicit existing root.
 * No search or parent-directory probing. Reject symlinked paths and file
 * replacement before reading. The worker's original tenant UID is unchanged. */
export async function readPolarisSource(root,file,maxBytes,known){
  if(typeof root!=="string"||typeof file!=="string"||!isAbsolute(root)||!isAbsolute(file)||!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>2<<20)
    throw Error("Invalid Polaris source budget");
  const rel=relative(resolve(root),resolve(file));
  if(!rel||rel===".."||rel.startsWith(".."+sep)||isAbsolute(rel))throw Error("Polaris source outside selected root");
  const canonicalRoot=await fs.realpath(root),path=resolve(canonicalRoot,rel);
  // Reject intermediate symlinks before attempting the child target.
  // Every directory inspected here is a component strictly inside the
  // selected canonical root. No existence/permission probe of the resolved
  // outside child is performed for a static symlink.
  let component=canonicalRoot;
  for(const name of rel.split(sep).slice(0,-1)){
    component=resolve(component,name);
    const entry=await fs.lstat(component);
    if(entry.isSymbolicLink()||!entry.isDirectory())throw Error("Polaris symlink source rejected");
  }
  const before=await fs.lstat(path);
  if(before.isSymbolicLink())throw Error("Polaris symlink source rejected");
  const canonical=await fs.realpath(path);
  if(canonical!==path)throw Error("Polaris symlink source rejected");
  const same=(a,b)=>a&&b&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ino===b.ino&&a.dev===b.dev;
  if(!before.isFile()||before.size>maxBytes)throw Error("Polaris source exceeds budget or is not regular");
  const fh=await fs.open(path,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
  try{
    const stat=await fh.stat();
    if(!stat.isFile()||!same(before,stat)||await fs.realpath(path)!==canonical)throw Error("Polaris source changed");
    const meta={size:stat.size,mtimeMs:stat.mtimeMs,ino:stat.ino,dev:stat.dev};
    if(known&&same(meta,known))return {meta,unchanged:true};
    const data=Buffer.alloc(stat.size+1);
    let used=0;
    while(used<data.length){const {bytesRead}=await fh.read(data,used,data.length-used,used);if(!bytesRead)break;used+=bytesRead;}
    if(used!==stat.size||!same(stat,await fh.stat())||await fs.realpath(path)!==canonical)throw Error("Polaris source changed while reading");
    return {meta,data:data.subarray(0,used)};
  } finally {await fh.close();}
}
