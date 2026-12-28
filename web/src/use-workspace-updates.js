import {ref,watch,onBeforeUnmount} from "vue";
const empty=()=>({intent:false,artifacts:false,intentions:false});
const tabs=["intent","artifacts","intentions"];
// The header's unread state is a server-derived boolean. It doesn't have a
// read token. Only an actual rendered page supplies the receipt to ACK.
export function useWorkspaceUpdates({scope,revision,api,currentTab}){
 const state=ref(empty());
 let generation=0,controller,timer,pending=false,running=false,writeVersion=0,dead=false;
 const attempted=new Set();
 const reset=()=>{
  generation++;controller?.abort();clearTimeout(timer);timer=undefined;pending=false;running=false;attempted.clear();state.value=empty();
 };
 const url=bot=>"/employees/"+encodeURIComponent(bot)+"/workspace-updates";
 const same=(gen,key)=>!dead&&gen===generation&&scope()?.key===key;
 function refresh(){
  if(dead||!scope())return;
  if(running){pending=true;return;}
  if(timer)return;
  timer=setTimeout(async()=>{
   timer=undefined;const current=scope();if(!current||dead)return;
   const gen=generation,key=current.key,version=writeVersion,c=controller=new AbortController();running=true;
   try{const result=await api(url(current.bot),"GET",undefined,{signal:c.signal,priority:"low"});
    if(same(gen,key)&&!c.signal.aborted&&version===writeVersion)state.value=Object.fromEntries(tabs.map(tab=>[tab,result.tabs?.[tab]===true]));
   }catch(e){if(same(gen,key)&&[401,403,404,410].includes(e?.status))state.value=empty();}
   finally{if(same(gen,key)){running=false;if(pending){pending=false;refresh();}}}
  },100);
 }
 async function seen(tab,token,bot){
  const current=scope();if(!current||current.bot!==bot||currentTab()!==tab||!tabs.includes(tab)||!/^[a-f0-9]{64}$/.test(token||"")||attempted.has(token))return;
  const gen=generation,key=current.key;
  attempted.add(token);writeVersion++;
  try{await api(url(bot),"POST",{tab,token});}
  catch(e){if(same(gen,key)){
   if([401,403,404,410].includes(e?.status))state.value=empty();
   attempted.delete(token);
  }}finally{if(same(gen,key)){writeVersion++;pending=false;refresh();}}
 }
 watch(()=>scope()?.key,()=>{reset();refresh();},{immediate:true});
 watch(revision,refresh);
 onBeforeUnmount(()=>{dead=true;reset();});
 return {state,seen};
}
