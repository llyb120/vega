// browser_eval evaluates a JavaScript expression in the private isolated
// page runtime (indirect eval), not a Function body. Share these exact
// expressions with the native fixture and its contract regression.
export const privateMarkerScript=(mark:string)=>`(()=>{document.title=${JSON.stringify(mark)}; document.body.textContent=${JSON.stringify(mark)}; return document.title;})()`;
export const privateMarkerRead="({title:document.title,body:document.body?.textContent??null})";
export const privateDownloadScript=(mark:string,name:string)=>`(()=>{const a=document.createElement('a'); a.href='data:text/plain;charset=utf-8,'+encodeURIComponent(${JSON.stringify(mark)}); a.download=${JSON.stringify(name)}; document.body.appendChild(a); a.click(); return a.download;})()`;
