import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

const exec=promisify(execFile);
/** Verify only the application's exact dedicated diagnostic directory/files.
 * Never inspect parents, credentials or broader filesystem. Administrator and
 * SYSTEM (or POSIX root) remain privileged OS principals, as for normal data.
 * No Windows ACL is changed; inability to prove the allowlist is fail-closed.
 */
export async function privateDiagnosticStorage(dir:string,file:string):Promise<boolean>{
  try{
    const paths=[dir,file];
    for(const p of [file+"-wal",file+"-shm",file+"-journal"]){
      const stat=await lstat(p).catch(e=>{if(e.code==="ENOENT")return;throw e;});
      if(!stat)continue;
      if(!stat.isFile()||stat.isSymbolicLink())return false;
      paths.push(p);
    }
    for(const [i,p]of paths.entries()){
      const s=await lstat(p);
      if(s.isSymbolicLink()||(i===0?!s.isDirectory():!s.isFile()))return false;
      if(process.platform!=="win32"&&(process.getuid?.()!==s.uid||(s.mode&0o077)!==0))return false;
    }
    if(process.platform!=="win32")return process.getuid!==undefined;
    const systemRoot=process.env.SystemRoot||process.env.WINDIR;
    if(!systemRoot)return false;
    const powershell=join(systemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe");
    // Pass paths as data, never as PowerShell source. No ambient provider keys
    // or request headers are passed to this short read-only OS query.
    const script=[
      "$ErrorActionPreference='Stop'",
      "$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
      "$trusted=@($me,'S-1-5-18','S-1-5-32-544')",
      "foreach ($p in (ConvertFrom-Json $env:VEGA_RAW_ACL_PATHS)) {",
      "  $a=Get-Acl -LiteralPath $p",
      "  $raw=[System.Security.AccessControl.RawSecurityDescriptor]::new($a.GetSecurityDescriptorBinaryForm(),0)",
      "  if ($null -eq $raw.DiscretionaryAcl -or $trusted -notcontains $raw.Owner.Value) {exit 2}",
      "  $allow=0",
      "  foreach($ace in $raw.DiscretionaryAcl) {",
      "    if ($ace -isnot [System.Security.AccessControl.CommonAce] -or $ace.IsCallback) {exit 2}",
      "    if ($ace.AceQualifier -eq 'AccessAllowed') {if ($trusted -notcontains $ace.SecurityIdentifier.Value) {exit 2};$allow++}",
      "    elseif ($ace.AceQualifier -ne 'AccessDenied') {exit 2}",
      "  }",
      "  if ($allow -eq 0) {exit 2}",
      "}",
      "[Console]::Out.Write('OK')",
    ].join("\n");
    const result=await exec(powershell,["-NoProfile","-NonInteractive","-Command",script],{
      windowsHide:true,timeout:4000,maxBuffer:4096,
      env:{SystemRoot:systemRoot,WINDIR:systemRoot,VEGA_RAW_ACL_PATHS:JSON.stringify(paths)},
    });
    return result.stdout.trim()==="OK";
  }catch{return false;}
}
