import { Worker } from "node:worker_threads";

// Independent worker: parse, credential detection, base64 and body hashing never
// execute on the provider/Engine event loop. No credential or rejected raw bytes
// are returned. Worker source is bundled with the server like its SQLite worker.
export const RAW_SCAN_WORKER_SOURCE=String.raw`
const {parentPort}=require("node:worker_threads");
const {createHash}=require("node:crypto");
function scanBody(body,api,secrets){
  if(!secrets.length)return "ok";
  if(secrets.some(s=>body.includes(Buffer.from(s))))return "credential_echo";
  if(!["openai-completions","openai-responses","anthropic-messages"].includes(api))return "incomplete";
  let sensitive=false,uncertain=false;
  const contains=s=>typeof s==="string"&&secrets.some(key=>s.includes(key));
  const mark=s=>{if(contains(s))sensitive=true;};
  // Lex every JSON string, including escaped keys. Duplicate properties
  // cannot establish an unambiguous streamed field/identity.
  function parse(raw){
    const value=JSON.parse(raw),stack=[];
    const lexer=/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/g;
    for(let m;(m=lexer.exec(raw));){
      const t=m[0];
      if(t==="{")stack.push(new Set());
      else if(t==="[")stack.push(null);
      else if(t==="}"||t==="]")stack.pop();
      else if(t[0]==='"'){
        const text=JSON.parse(t);mark(text);
        let p=lexer.lastIndex;while(p<raw.length&&" \t\r\n".includes(raw[p]))p++;
        if(raw[p]===":"){
          const keys=stack[stack.length-1];
          if(!keys||keys.has(text))uncertain=true;else keys.add(text);
        }
      }
    }
    return value;
  }
  function nested(value,depth=0){
    if(typeof value==="string"){
      mark(value);
      // Actual tool arguments are often nested encoded JSON.
      if(depth<4&&/^\s*[\[{]/.test(value))try{nested(parse(value),depth+1);}catch{}
    }else if(Array.isArray(value))for(const x of value)nested(x,depth);
    else if(value&&typeof value==="object")for(const [key,x]of Object.entries(value)){mark(key);nested(x,depth);}
  }
  const lanes=new Map(),indices=new Map(),forms=new Map(),toolIds=new Map(),toolSlots=new Map();
  const goodIndex=v=>Number.isSafeInteger(v)&&v>=0&&v<=1000000;
  function index(group,v,count){
    let g=indices.get(group);if(!g){g={implicit:false,explicit:new Set()};indices.set(group,g);}
    if(v===undefined){
      if(count!==1||[...g.explicit].some(i=>i!==0))uncertain=true;
      g.implicit=true;return 0;
    }
    if(!goodIndex(v)){uncertain=true;return 0;}
    if(g.implicit&&v!==0)uncertain=true;
    g.explicit.add(v);return v;
  }
  function add(key,value,args=false){
    if(value===undefined||value===null)return;
    if(typeof value!=="string"){uncertain=true;return;}
    let lane=lanes.get(key);if(!lane){lane={parts:[],args};lanes.set(key,lane);}
    lane.parts.push(value);if(args)lane.args=true;
  }
  function form(key,value){
    const old=forms.get(key);
    if(old!==undefined&&old!==value)uncertain=true;
    forms.set(key,value);
  }
  function content(key,value){
    if(value==null)return;
    if(typeof value==="string"){form(key,"string");add(key,value);return;}
    if(!Array.isArray(value)){uncertain=true;return;}
    if(!value.length)return;
    form(key,"parts");
    const seen=new Set();
    for(const part of value){
      const i=index(key+":part",typeof part==="object"&&part?part.index:undefined,value.length);
      if(seen.has(i))uncertain=true;seen.add(i);
      if(typeof part==="string")add(key+":"+i,part);
      else if(part&&["text","output_text","refusal","reasoning","thinking"].includes(part.type)){
        add(key+":"+i,part.text??part.refusal??part.thinking??part.reasoning);
      }else uncertain=true;
    }
  }
  function openAI(frame){
    if(frame.choices===undefined){
      if(frame.delta!==undefined||frame.content_block!==undefined||frame.tool_calls!==undefined)uncertain=true;
      return;
    }
    if(!Array.isArray(frame.choices)){uncertain=true;return;}
    const seen=new Set();
    for(const ch of frame.choices){
      if(!ch||typeof ch!=="object"){uncertain=true;continue;}
      const i=index("choice",ch.index,frame.choices.length);
      if(seen.has(i))uncertain=true;seen.add(i);
      const key="choice:"+i,d=ch.delta;
      if(d==null){if(ch.text!==undefined)add(key+":legacy-text",ch.text);continue;}
      if(typeof d!=="object"||Array.isArray(d)){uncertain=true;continue;}
      content(key+":content",d.content);
      for(const name of ["text","reasoning_content","reasoning","thinking","refusal"])add(key+":"+name,d[name]);
      // The native completion parser aliases reasoning_content/reasoning.
      // Also inspect that exact selected stream when a gateway changes aliases.
      add(key+":selected-reasoning",d.reasoning_content||d.reasoning||undefined);
      if(d.function_call!=null){
        if(typeof d.function_call!=="object"){uncertain=true;}
        else{add(key+":legacy-function:name",d.function_call.name);add(key+":legacy-function:arguments",d.function_call.arguments,true);
          if(Object.keys(d.function_call).some(k=>!["name","arguments"].includes(k)))uncertain=true;}
      }
      if(d.tool_calls!=null){
        if(!Array.isArray(d.tool_calls)){uncertain=true;}
        else{
          const seenTool=new Set();
          for(const call of d.tool_calls){
            if(!call||typeof call!=="object"){uncertain=true;continue;}
            const j=index(key+":tool",call.index,d.tool_calls.length);
            if(seenTool.has(j))uncertain=true;seenTool.add(j);
            const tk=key+":tool:"+j;
            if(typeof call.id==="string"&&call.id){
              const known=toolIds.get(tk);
              // Two different identities in a single implicit/explicit slot
              // cannot safely be treated as one concatenated argument stream.
              if(known!==undefined&&known!==call.id)uncertain=true;
              toolIds.set(tk,call.id);
              // completionFragments merges a repeated native ID even if its
              // index changes. We cannot retain an ambiguous split lane.
              const identity=JSON.stringify([key,call.id]),previousSlot=toolSlots.get(identity);
              if(previousSlot!==undefined&&previousSlot!==j)uncertain=true;
              toolSlots.set(identity,j);
            }
            add(tk+":id",call.id);
            if(call.function!=null){
              if(typeof call.function!=="object"){uncertain=true;continue;}
              add(tk+":name",call.function.name);add(tk+":arguments",call.function.arguments,true);
              if(Object.keys(call.function).some(k=>!["name","arguments"].includes(k)))uncertain=true;
            }
            if(Object.keys(call).some(k=>!["index","id","type","function"].includes(k)))uncertain=true;
          }
        }
      }
      if(Object.keys(d).some(k=>!["role","content","text","reasoning_content","reasoning","thinking","refusal","function_call","tool_calls"].includes(k)&&d[k]!=null))uncertain=true;
    }
  }
  function responses(frames){
    const byIndex=new Map(),byId=new Map();
    for(const {data:d}of frames){
      const id=d.item_id??d.item?.id,i=d.output_index;
      if(d.item_id&&d.item?.id&&d.item_id!==d.item.id)uncertain=true;
      if(id!==undefined&&typeof id!=="string")uncertain=true;
      if(i!==undefined&&!goodIndex(i))uncertain=true;
      if(typeof id==="string"&&goodIndex(i)){
        if(byIndex.has(i)&&byIndex.get(i)!==id||byId.has(id)&&byId.get(id)!==i)uncertain=true;
        byIndex.set(i,id);byId.set(id,i);
      }
    }
    const unboundId=new Set(),unboundIndex=new Set();
    for(const {data:d}of frames){
      if(typeof d.item_id==="string"&&!byId.has(d.item_id))unboundId.add(d.item_id);
      if(goodIndex(d.output_index)&&!byIndex.has(d.output_index))unboundIndex.add(d.output_index);
    }
    if(unboundId.size&&unboundIndex.size)uncertain=true;
    function output(d){
      const id=d.item_id??d.item?.id,i=d.output_index;
      if(typeof id==="string"&&id)return JSON.stringify(["response","item",id]);
      if(goodIndex(i))return byIndex.has(i)?JSON.stringify(["response","item",byIndex.get(i)]):JSON.stringify(["response","index",i]);
      uncertain=true;return "unknown";
    }
    function part(d,field,channel){
      const group=output(d)+":"+channel;
      return group+":"+index(group+":part",d[field],1);
    }
    for(const {data:d,event}of frames){
      const type=d.type||event;
      if(typeof type!=="string"){if(d.delta!==undefined)uncertain=true;continue;}
      if(type==="response.output_text.delta"){add(part(d,"content_index","text"),d.delta);add("response:projected-text",d.delta);}
      else if(type==="response.refusal.delta")add(part(d,"content_index","refusal"),d.delta);
      else if(type==="response.reasoning_text.delta"){add(part(d,"content_index","reasoning"),d.delta);add("response:projected-reasoning",d.delta);}
      else if(type==="response.reasoning_summary_text.delta"){add(part(d,"summary_index","summary"),d.delta);add("response:projected-reasoning",d.delta);}
      else if(type==="response.function_call_arguments.delta")add(output(d)+":arguments",d.delta,true);
      else if(type==="response.output_item.added"){
        const item=d.item;
        if(!item||typeof item!=="object"){uncertain=true;continue;}
        const key=output(d);
        if(item.type==="function_call")add(key+":arguments",item.arguments,true);
        else if(item.type==="message"){
          for(const [i,p]of (Array.isArray(item.content)?item.content:[]).entries()){
            if(p?.type==="output_text")add(key+":text:"+i,p.text);
            else if(p?.type==="refusal")add(key+":refusal:"+i,p.refusal);
            else uncertain=true;
          }
        }else if(item.type==="reasoning"){
          for(const [i,p]of (Array.isArray(item.summary)?item.summary:[]).entries()){
            if(p?.type==="summary_text")add(key+":summary:"+i,p.text);else uncertain=true;
          }
          for(const [i,p]of (Array.isArray(item.content)?item.content:[]).entries()){
            if(p?.type==="reasoning_text")add(key+":reasoning:"+i,p.text);else uncertain=true;
          }
        }else uncertain=true;
      }else if(type==="response.content_part.added"){
        const p=d.part;
        if(p?.type==="output_text")add(part(d,"content_index","text"),p.text);
        else if(p?.type==="refusal")add(part(d,"content_index","refusal"),p.refusal);
        else if(p?.type==="reasoning_text")add(part(d,"content_index","reasoning"),p.text);
        else uncertain=true;
      }else if(type==="response.reasoning_summary_part.added"){
        if(d.part?.type==="summary_text")add(part(d,"summary_index","summary"),d.part.text);else uncertain=true;
      }else if(type.endsWith(".delta")||d.delta!==undefined)uncertain=true;
    }
  }
  function anthropic(frames){
    const blocks=new Map();
    for(const {data:d,event}of frames){
      const type=d.type||event;
      if(type==="content_block_start"){
        if(!goodIndex(d.index)||blocks.has(d.index)||!d.content_block){uncertain=true;continue;}
        const b=d.content_block,key="anthropic:"+d.index;
        blocks.set(d.index,b.type);
        if(b.type==="text"){add(key+":text",b.text);add("anthropic:projected-text",b.text);}
        else if(b.type==="thinking"){add(key+":thinking",b.thinking);add("anthropic:projected-reasoning",b.thinking);add(key+":signature",b.signature);}
        else if(b.type==="tool_use"){} // complete initial input, not a JSON delta
        else uncertain=true;
      }else if(type==="content_block_delta"){
        const b=blocks.get(d.index),key="anthropic:"+d.index,delta=d.delta;
        if(!goodIndex(d.index)||!b||!delta){uncertain=true;continue;}
        if(b==="text"&&delta.type==="text_delta"){add(key+":text",delta.text);add("anthropic:projected-text",delta.text);}
        else if(b==="thinking"&&delta.type==="thinking_delta"){add(key+":thinking",delta.thinking);add("anthropic:projected-reasoning",delta.thinking);}
        else if(b==="thinking"&&delta.type==="signature_delta")add(key+":signature",delta.signature);
        else if(b==="tool_use"&&delta.type==="input_json_delta")add(key+":arguments",delta.partial_json,true);
        else uncertain=true;
      }else if(type!=="message_delta"&&typeof type==="string"&&type.endsWith("_delta"))uncertain=true;
    }
  }
  function completeArgs(v){if(typeof v==="string"&&v)try{nested(parse(v));}catch{uncertain=true;}}
  function completeParts(parts){
    if(parts==null||typeof parts==="string")return;
    if(!Array.isArray(parts)){uncertain=true;return;}
    const text=[],reasoning=[];
    for(const p of parts){
      if(!p||typeof p!=="object"||Array.isArray(p)){uncertain=true;continue;}
      if(p.type==="text"||p.type==="output_text"){if(typeof p.text==="string")text.push(p.text);else uncertain=true;}
      else if(p.type==="refusal"){if(typeof p.refusal==="string")text.push(p.refusal);else uncertain=true;}
      else if(["thinking","reasoning_text","summary_text"].includes(p.type)){const v=p.thinking??p.text;if(typeof v==="string")reasoning.push(v);else uncertain=true;}
      else if(p.type==="tool_use"){if(!p.input||typeof p.input!=="object"||Array.isArray(p.input))uncertain=true;}
      else uncertain=true;
    }
    mark(text.join(""));mark(reasoning.join(""));
  }
  function jsonProjection(v){
    if(api==="openai-completions"&&Array.isArray(v?.choices))for(const choice of v.choices){
      const m=choice?.message;if(!m){uncertain=true;continue;}
      completeParts(m.content);if(m.function_call)completeArgs(m.function_call.arguments);
      for(const tool of Array.isArray(m.tool_calls)?m.tool_calls:[])completeArgs(tool?.function?.arguments);
    }
    else if(api==="openai-responses"&&Array.isArray(v?.output)){
      const text=[],reasoning=[];
      for(const item of v.output){
        if(!item||!["message","reasoning","function_call"].includes(item.type))uncertain=true;
        completeParts(item?.content);completeParts(item?.summary);
        if(item?.type==="function_call")completeArgs(item.arguments);
        for(const p of Array.isArray(item?.content)?item.content:[]){if(p?.type==="output_text")text.push(p.text||"");if(p?.type==="reasoning_text")reasoning.push(p.text||"");}
        for(const p of Array.isArray(item?.summary)?item.summary:[])if(p?.type==="summary_text")reasoning.push(p.text||"");
      }
      mark(text.join(""));mark(reasoning.join(""));
    }else if(api==="anthropic-messages")completeParts(v?.content);
  }
  try{
    const text=new TextDecoder("utf-8",{fatal:true}).decode(body).replace(/^\uFEFF/,"");
    if(/^\s*[\[{]/.test(text)){
      const v=parse(text);nested(v);jsonProjection(v);
      if(!v||Array.isArray(v)||typeof v!=="object")uncertain=true;
      if(api==="openai-completions"&&!Array.isArray(v?.choices)||api==="openai-responses"&&!Array.isArray(v?.output)||api==="anthropic-messages"&&!Array.isArray(v?.content))uncertain=true;
      if(v?.choices?.some?.(c=>c?.delta!=null))uncertain=true;
    }else{
      const frames=[];
      for(const block of text.replace(/\r\n?/g,"\n").split(/\n\n/)){
        const lines=block.split("\n"),data=lines.filter(l=>l.startsWith("data:")).map(l=>l.slice(5).replace(/^ /,"")).join("\n");
        if(!data||data==="[DONE]")continue;
        const event=lines.find(l=>l.startsWith("event:"))?.slice(6).trim();
        const v=parse(data);nested(v);
        if(!v||Array.isArray(v)||typeof v!=="object"){uncertain=true;continue;}
        frames.push({data:v,event});
      }
      if(!frames.length)uncertain=true;
      // The final Responses snapshot can carry complete output even when no
      // streamed text arrived, or after fragmented output-item projections.
      if(api==="openai-responses")for(const {data,event}of frames)if((data.type||event)==="response.completed"&&data.response)jsonProjection(data.response);
      if(api==="openai-completions")for(const {data}of frames)openAI(data);
      else if(api==="openai-responses")responses(frames);
      else if(api==="anthropic-messages")anthropic(frames);
      else uncertain=true;
      for(const lane of lanes.values()){
        const joined=lane.parts.join("");mark(joined);
        if(lane.args&&joined)try{nested(parse(joined));}catch{uncertain=true;}
        // A stream may stop partway through a known credential. A meaningful
        // prefix at the end of a logical delta stream is uncertain, unlike
        // a prefix in an unrelated complete metadata field.
        for(const key of secrets){
          if(key.length<=8)continue;
          const pos=joined.lastIndexOf(key.slice(0,8));
          if(pos>=0&&joined.length-pos<key.length)uncertain=true;
        }
      }
    }
  }catch{uncertain=true;}
  return sensitive?"credential_echo":uncertain?"incomplete":"ok";
}
parentPort.on("message",m=>{
  try{
    if(m.op==="scan"){
      const body=Buffer.from(m.buffer,m.offset,m.length),verdict=scanBody(body,m.api,m.secrets);
      if(verdict!=="ok")parentPort.postMessage({id:m.id,result:{state:verdict}});
      else parentPort.postMessage({id:m.id,result:{state:"ok",encoded:body.toString("base64"),digest:createHash("sha256").update(body).digest("hex")}});
    }else if(m.op==="verify"){
      const bytes=Buffer.from(m.encoded,"base64");
      parentPort.postMessage({id:m.id,result:bytes.length===m.length&&createHash("sha256").update(bytes).digest("hex")===m.digest});
    }else parentPort.postMessage({id:m.id,error:true});
  }catch{parentPort.postMessage({id:m.id,error:true});}
});
`;

type Scanned={state:"ok"|"credential_echo"|"incomplete";encoded?:string;digest?:string};
type Job={resolve:(v:any)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>};
export class ProviderRawScanner{
  private worker?:Worker;private retiring?:Promise<unknown>;private pending=new Map<number,Job>();private sequence=0;private closed=false;
  private workerFactory(){return new Worker(RAW_SCAN_WORKER_SOURCE,{eval:true,env:{},resourceLimits:{maxOldGenerationSizeMb:64,maxYoungGenerationSizeMb:16}});}
  private getWorker(){
    if(this.closed||this.retiring)throw Error("Diagnostic scanner unavailable");
    if(this.worker)return this.worker;
    const w=this.worker=this.workerFactory();w.unref();
    w.on("message",msg=>{
      if(w!==this.worker)return;
      const job=this.pending.get(msg.id);if(!job)return;
      this.pending.delete(msg.id);clearTimeout(job.timer);
      if(msg.error)job.reject(Error("Diagnostic scanner failed"));else job.resolve(msg.result);
      if(!this.pending.size)w.unref();
    });
    w.on("error",()=>this.fail(w));
    w.on("exit",()=>{if(w===this.worker)this.fail(w);});
    return w;
  }
  private fail(w:Worker){
    if(w!==this.worker)return;
    this.worker=undefined;
    for(const job of this.pending.values()){clearTimeout(job.timer);job.reject(Error("Diagnostic scanner unavailable"));}
    this.pending.clear();
    this.retiring=w.terminate().catch(()=>{}).finally(()=>{this.retiring=undefined;});
  }
  private request<T>(message:Record<string,unknown>,transfer:ArrayBuffer[]=[]):Promise<T>{
    if(this.pending.size>=2)return Promise.reject(Error("Diagnostic scanner busy"));
    let w:Worker;try{w=this.getWorker();}catch(e){return Promise.reject(e);}
    const id=++this.sequence;
    return new Promise<T>((resolve,reject)=>{
      const timer=setTimeout(()=>this.fail(w),5000);timer.unref?.();
      this.pending.set(id,{timer,resolve,reject});w.ref();
      try{w.postMessage({...message,id},transfer);}catch{this.fail(w);}
    });
  }
  scan(body:Buffer,api:string,secrets:readonly string[]){
    if(!(body.buffer instanceof ArrayBuffer)||body.byteOffset!==0)return Promise.reject(Error("Invalid diagnostic buffer"));
    return this.request<Scanned>({op:"scan",buffer:body.buffer,offset:0,length:body.byteLength,api,secrets},[body.buffer]);
  }
  verify(encoded:string,length:number,digest:string){
    return this.request<boolean>({op:"verify",encoded,length,digest});
  }
  async close(){this.closed=true;if(this.worker)this.fail(this.worker);await this.retiring;}
}
