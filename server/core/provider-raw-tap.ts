// Single-consumer observation of bytes returned by the original Fetch reader.
// No tee/clone, no extra pull/drain, and no awaited persistence on this path.
export type RawScope = { actor:string; owner:string; session:string; employee?:string; task?:string; generation?:string; stamp:string; turn:string };
export type RawCounts = { frames:number; textChars:number; reasoningChars:number; callFragments:number; finalTextChars?:number; finalReasoningChars?:number; formalCalls?:number; finish?:string; wireFinish?:string; protocolTerminal?:boolean };
export type RawState = "complete"|"incomplete"|"truncated"|"credential_echo"|"dropped_capacity"|"writer_failed"|"privacy_unverified";
export type RawMeta = RawScope & {requestId:string; provider:string; model:string; api:string; at:number; expiresAt:number; state:RawState; observedBytes:number; bodySha256?:string; eof:boolean; status?:number; outcome?:string; counts:RawCounts};
export type RawRecord = {meta:RawMeta; body?:Buffer; secrets:readonly string[]};
export type RawCollector = {begin(scope:RawScope,requestId:string,provider:string,model:string,api:string,secrets:readonly string[]):RawCapture|undefined};
const taps=new WeakMap<Response,RawCapture>();
export function tapProviderResponse(response:Response,capture:RawCapture|undefined) {
  if(capture){capture.meta.status=response.status;taps.set(response,capture);}
  return response;
}
export function providerResponseReader(response:Response):ReadableStreamDefaultReader<Uint8Array>{
  const reader=response.body!.getReader(),capture=taps.get(response);
  if(!capture)return reader;
  return {
    get closed(){return reader.closed;},
    async read(){const part=await reader.read();if(part.done)capture.eof();else if(part.value)capture.observe(part.value);return part;},
    cancel:reason=>reader.cancel(reason),
    releaseLock:()=>reader.releaseLock(),
  };
}
export class RawCapture{
  private data?:Buffer;
  private used=0;
  private finished=false;
  constructor(readonly meta:RawMeta,readonly secrets:readonly string[],capacity:number,private submit:(r:RawRecord)=>void){
    // Dedicated zeroed buffer: the worker receives only this owned backing
    // allocation, never a pooled slab or uninitialized adjacent memory.
    this.data=Buffer.alloc(capacity);
  }
  observe(bytes:Uint8Array){
    if(this.finished)return;
    this.meta.observedBytes+=bytes.byteLength;
    if(!this.data)return;
    if(this.used+bytes.byteLength>this.data.length){this.meta.state="truncated";this.data=undefined;return;}
    try{this.data.set(bytes,this.used);this.used+=bytes.byteLength;}catch{this.meta.state="truncated";this.data=undefined;}
  }
  eof(){if(!this.finished)this.meta.eof=true;}
  finish(outcome:string,parsed?:{text?:string;thinking?:string;calls?:readonly unknown[];finishReason?:string}){
    if(this.finished)return;this.finished=true;
    this.meta.outcome=outcome;
    if(this.meta.state!=="truncated")this.meta.state=this.meta.eof?"complete":"incomplete";
    if(parsed){const c=this.meta.counts;c.finalTextChars=parsed.text?.length||0;c.finalReasoningChars=parsed.thinking?.length||0;c.formalCalls=parsed.calls?.length||0;}
    // Only recognized protocol terminal enums, never provider-supplied prose.
    if(parsed?.finishReason&&/^(stop|tool_calls|function_call|length|max_tokens|max_output_tokens|end_turn|tool_use|stop_sequence|content_filter|completed|incomplete)$/i.test(parsed.finishReason))this.meta.counts.finish=parsed.finishReason;
    const body=this.data?.subarray(0,this.used);this.data=undefined;
    this.submit({meta:this.meta,body,secrets:this.secrets});
  }
}
