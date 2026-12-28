// Background reads for the same authorized viewport are deliberately
// separate from navigation. Coalesce bursts without aborting each other;
// cancellation is reserved for a real scope/navigation transition.
export function coalescedViewportRead(run) {
 let work;
 return {
  cancel(){const old=work;work=undefined;old?.controller.abort();},
  request(){
   if(work){work.again=true;return;}
   const current=work={controller:new AbortController(),again:false};
   const live=()=>work===current&&!current.controller.signal.aborted;
   void (async()=>{
    try{
     do{current.again=false;await run(current.controller.signal,live);}while(live()&&current.again);
    }finally{if(work===current)work=undefined;}
   })();
  },
 };
}
// Re-read the previously shown range with the new authorized head/cursor.
// A newer publication must not silently discard already visited older pages.
// No old cursor or unchecked old row is carried into the fresh result.
export async function refreshVisiblePages(read,tail,live,extract=page=>page.cards,covers=(rows,last)=>rows.some(row=>row.key===last)||rows.at(-1)?.key<last){
 const rows=[],seen=new Set();let first,page,before="";
 do{
  page=await read(before);
  if(!live())return;
  first??=page;const items=extract(page);
  if(!Array.isArray(items))throw Error("Invalid refreshed page");
  rows.push(...items);
  before=page.before||"";
  if(!before||!tail||covers(rows,tail))break;
  if(seen.has(before))throw Error("Repeated refresh cursor");
  seen.add(before);
 }while(live());
 if(!live())return;
 return {first,rows,before};
}
export const accessDenied=error=>[401,403,404,410].includes(error?.status);
export const transientRefreshError=error=>!!(error?.network||error?.status>=500||error?.status===429);
