<script setup vapor>
import {computed,nextTick,onBeforeUnmount,onMounted,ref,shallowRef,watch} from "vue";
import Icon from "./Icon.vue";
import IntentDetail from "./IntentDetail.vue";
import {generateClientMessageId} from "./use-outbox.js";
import {INTENT_LABELS,NOTE_LIMIT,QUOTE_LIMIT,COMMENT_LIMIT,intentAnnotationDocument,parseIntentNotes} from "../../shared/intent-annotations";
const props=defineProps({card:Object,employeeId:String,api:Function,readOnly:Boolean,initialDraft:Object});
const emit=defineEmits(["submitted","draft"]);
const host=ref(null),editing=ref(false),picked=shallowRef(null),selection=shallowRef(null),notes=shallowRef([]),comment=ref(""),editingIndex=ref(-1),busy=ref(false),error=ref("");
let retry,dead=false;
const writable=computed(()=>!!(props.employeeId&&props.card?.current&&props.card.canCorrect===true&&!props.readOnly&&Number.isSafeInteger(props.card.correctionRevision)&&props.card.correctionFence));
const identity=computed(()=>writable.value?JSON.stringify([props.employeeId,props.card.key,props.card.slot,props.card.task,props.card.matter.id,props.card.correctionRevision,props.card.correctionFence]):"");
const fields=computed(()=>!writable.value||!editing.value?[]:Object.entries(INTENT_LABELS).flatMap(([key,label])=>{
 const md=key==="goal"?props.card.title:props.card.intentFields?.find(f=>f.label===label)?.value;
 return typeof md==="string"&&md.trim()?[{key,label,...intentAnnotationDocument(md)}]:[];
}));
function snapshot(){emit("draft",identity.value&&editing.value?{identity:identity.value,notes:[...notes.value],picked:picked.value,comment:comment.value,index:editingIndex.value,retry}:null);}
function reset(publish=true){editing.value=false;picked.value=null;selection.value=null;notes.value=[];comment.value="";editingIndex.value=-1;error.value="";busy.value=false;retry=undefined;if(publish)snapshot();}
watch(identity,()=>{
 reset(false);const d=props.initialDraft;
 if(!identity.value||!d||d.identity!==identity.value)return;
 editing.value=true;notes.value=d.notes||[];picked.value=d.picked||null;comment.value=d.comment||"";editingIndex.value=d.index??-1;retry=d.retry;
},{immediate:true});
function start(){if(!identity.value)return;const anchor=selection.value;editing.value=true;snapshot();if(anchor)compose(anchor);}
function exitEditor(){if((notes.value.length||comment.value.trim())&&!confirm("放弃这次尚未发送的意图批注？"))return;reset();}
function bodyFor(field){return host.value?.querySelector('[data-note-body="'+field+'"]');}
function validRange(range,field,node){
 if(!node||!node.contains(range.startContainer)||!node.contains(range.endContainer))return;
 const raw=range.toString(),quote=raw.trim();if(!quote||quote.length>QUOTE_LIMIT)return;
 const before=document.createRange();before.selectNodeContents(node);before.setEnd(range.startContainer,range.startOffset);
 const start=before.toString().length+raw.indexOf(quote),source=fields.value.find(f=>f.key===field);
 if(!source||source.plain.slice(start,start+quote.length)!==quote)return;
 return {field,start,quote};
}
function detect(){
 if(!writable.value||busy.value)return;const sel=getSelection();if(!sel?.rangeCount||sel.isCollapsed){selection.value=null;return;}
 const r=sel.getRangeAt(0),parent=r.startContainer.nodeType===1?r.startContainer:r.startContainer.parentElement,body=parent?.closest("[data-note-body]");
 if(!editing.value){
  const el=parent?.closest(".markdown-body"),label=el?.closest("[data-note-label]")?.dataset.noteLabel;
  const key=Object.keys(INTENT_LABELS).find(k=>INTENT_LABELS[k]===label);
  if(el&&host.value?.contains(el)&&key&&el.contains(r.endContainer)){
   const md=key==="goal"?props.card.title:props.card.intentFields?.find(f=>f.label===label)?.value;
   if(md){
    const raw=r.toString(),quote=raw.trim(),prefix=document.createRange();prefix.selectNodeContents(el);prefix.setEnd(r.startContainer,r.startOffset);
    // Exclude renderer-only code-copy controls; never guess offsets by
    // searching for the first occurrence in a field with repeated text.
    const content=prefix.cloneContents();content.querySelectorAll(".code-head,details.code-fold > summary").forEach(n=>n.remove());
    const start=content.textContent.length+raw.indexOf(quote);
    if(quote&&quote.length<=QUOTE_LIMIT&&intentAnnotationDocument(md).plain.slice(start,start+quote.length)===quote){selection.value={field:key,start,quote};return;}
   }
  }
  selection.value=null;return;
 }
 selection.value=body&&host.value?.contains(body)?validRange(r,body.dataset.noteBody,body)||null:null;
}
function compose(anchor,index=-1){
 if(!anchor||busy.value||picked.value)return;
 const same=notes.value.findIndex(n=>n.field===anchor.field&&n.start===anchor.start&&n.quote===anchor.quote);if(same>=0)index=same;
 if(index<0&&notes.value.length>=NOTE_LIMIT){error.value="一次最多可发 "+NOTE_LIMIT+" 条批注。";return;}
 editingIndex.value=index;picked.value={field:anchor.field,start:anchor.start,quote:anchor.quote};comment.value=index>=0?notes.value[index].comment:"";error.value="";selection.value=null;
 getSelection()?.removeAllRanges();snapshot();void nextTick(()=>host.value?.querySelector(".intent-note-input")?.focus());
}
function choose(field){
 if(selection.value?.field===field.key){compose(selection.value);return;}
 const n=bodyFor(field.key);if(!n)return;
 const r=document.createRange();r.selectNodeContents(n);const anchor=validRange(r,field.key,n);
 if(anchor)compose(anchor);else error.value="这一项较长，请选中文字，或点要批注的段落。";
}
function paragraph(event,field){
 if(picked.value||busy.value||getSelection()?.toString().trim())return;
 const block=event.target.closest("li,p,pre,td,th,blockquote,h1,h2,h3,h4,h5,h6");
 const body=bodyFor(field.key);if(!block||!body?.contains(block)||event.target.closest("a,button"))return;
 const range=document.createRange();range.selectNodeContents(block);const anchor=validRange(range,field.key,body);
 if(anchor)compose(anchor);else error.value="段落较长，请选中需更正的几个字。";
}
function dropPick(){picked.value=null;comment.value="";editingIndex.value=-1;error.value="";snapshot();}
function save(){if(!picked.value||!comment.value.trim()||busy.value)return;const note={...picked.value,comment:comment.value.trim()},list=[...notes.value];
 if(editingIndex.value>=0)list[editingIndex.value]=note;else list.push(note);
 if(!parseIntentNotes(list)){error.value="批注过长，请缩短选文或更正。";return;}notes.value=list;retry=undefined;dropPick();}
function remove(i){if(!busy.value){notes.value=notes.value.filter((_,idx)=>idx!==i);retry=undefined;dropPick();}}
async function submit(){
 const c=props.card,scope=identity.value,annotations=parseIntentNotes(notes.value);if(!scope||!annotations||busy.value||picked.value)return;
 const sig=JSON.stringify(annotations);if(!retry||retry.sig!==sig)retry={sig,id:generateClientMessageId()};busy.value=true;error.value="";snapshot();
 try{const result=await props.api("/employees/"+encodeURIComponent(props.employeeId)+"/active-intents/correct","POST",{key:c.key,slot:c.slot,task:c.task,matterId:c.matter.id,anchorTaskId:c.matter.anchor,revision:c.correctionRevision,fence:c.correctionFence,annotations,clientMessageId:retry.id});
  if(!result?.ok)throw Error("未能发送批注，请刷新后重试。");if(!dead&&identity.value===scope){reset();emit("submitted");}
 }catch(e){if(!dead&&identity.value===scope)error.value=e?.message||"暂时无法发送，请重试。";}
 finally{if(!dead&&identity.value===scope)busy.value=false;}
}
// A Highlight object holds ranges from all visible instances. Each instance
// removes only the ranges it installed; stored offsets remain authoritative.
let registered=[];
function clearMarks(){const group=globalThis.CSS?.highlights?.get("vega-intent-notes");if(group)registered.forEach(r=>group.delete(r));registered=[];}
function paint(){
 clearMarks();if(!editing.value||!writable.value||!globalThis.CSS?.highlights||!globalThis.Highlight)return;
 let group=CSS.highlights.get("vega-intent-notes");if(!group){group=new Highlight();CSS.highlights.set("vega-intent-notes",group);}
 for(const n of [...notes.value,...(picked.value?[picked.value]:[])]){
  const el=bodyFor(n.field);if(!el)continue;
  const reader=document.createTreeWalker(el,NodeFilter.SHOW_TEXT),r=document.createRange(),end=n.start+n.quote.length;let node,total=0;
  while(node=reader.nextNode()){const next=total+node.length;
   if(total<=n.start&&n.start<next)r.setStart(node,n.start-total);
   if(total<end&&end<=next){r.setEnd(node,end-total);if(r.toString()===n.quote){group.add(r);registered.push(r);}break;}total=next;
  }
 }
}
watch([editing,notes,picked,writable],()=>nextTick(()=>{if(!dead)paint();}),{immediate:true});
onMounted(()=>document.addEventListener("selectionchange",detect));onBeforeUnmount(()=>{dead=true;clearMarks();document.removeEventListener("selectionchange",detect);});
</script>
<template>
 <section ref="host" class="intent-annotated">
  <div v-if="writable&&!editing" class="intent-note-tools"><button type="button" class="note-entry" @pointerdown.prevent @click="start"><Icon name="edit" :size="15"/>{{selection?'批注所选文字':'批注纠正'}}</button></div>
  <IntentDetail v-if="!editing||!writable" :card="card"/>
  <div v-else class="intent-note-edit">
   <header class="intent-note-toolbar"><div><strong>批注纠正</strong><span>选中文字或点一段，写下要怎么改。</span></div><button type="button" class="note-link" :disabled="busy" @click="exitEditor">退出</button></header>
   <section v-for="f in fields" :key="f.key" :class="['note-field',{'has-notes':notes.some(n=>n.field===f.key)}]">
    <header><h5>{{f.label}}</h5><button type="button" class="note-link note-field-add" :aria-label="'批注'+f.label" :disabled="busy||!!picked" @pointerdown.prevent @click="choose(f)">{{selection?.field===f.key?'批注所选文字':'批注此项'}}</button></header>
    <div class="markdown-body note-source" :data-note-body="f.key" v-html="f.html" @pointerup="detect" @keyup="detect" @click="paragraph($event,f)"></div>
    <template v-for="(n,i) in notes" :key="i"><article v-if="n.field===f.key&&editingIndex!==i" class="saved-intent-note">
     <div><strong>批注 {{i+1}}</strong><button type="button" class="note-link" :disabled="busy||!!picked" @click="compose(n,i)">编辑</button><button type="button" class="note-link" :disabled="busy||!!picked" @click="remove(i)">移除</button></div>
     <blockquote>{{n.quote}}</blockquote><p>{{n.comment}}</p>
    </article></template>
    <form v-if="picked?.field===f.key" class="note-compose" @submit.prevent="save">
     <blockquote>{{picked.quote}}</blockquote><textarea :value="comment" class="intent-note-input" rows="2" :maxlength="COMMENT_LIMIT" aria-label="这段应该如何理解" placeholder="这段应该如何理解？" @input="comment=$event.target.value;snapshot()"/>
     <div><button type="button" class="note-link" @click="dropPick">取消</button><button type="submit" class="note-entry" :disabled="!comment.trim()">保存批注</button></div>
    </form>
   </section>
   <p v-if="error" class="note-error" role="alert">{{error}}</p>
   <footer><span>{{notes.length?'只调整批注的内容':'未批注的要求保持不变'}}</span><button type="button" class="note-submit" :disabled="busy||!notes.length||!!picked" @click="submit">{{busy?'发送中…':'发送批注'+(notes.length?'（'+notes.length+'）':'')}}</button></footer>
  </div>
 </section>
</template>
<style>
::highlight(vega-intent-notes){background:#ffc64662;text-decoration:underline;text-decoration-color:#c98419}
</style>
<style scoped>
.intent-annotated{min-width:0;color:var(--text);overflow-wrap:anywhere}.intent-note-tools{display:flex;justify-content:flex-start;margin:6px 0}
.note-entry,.note-link,.note-submit{display:inline-flex;align-items:center;justify-content:center;gap:6px;max-width:100%;min-height:32px;border:0;border-radius:7px;padding:5px 9px;font:inherit;font-size:12px;line-height:1.4;cursor:pointer}
.note-entry{background:var(--accent-bg,var(--surface-2));color:var(--accent-text);font-weight:600}.note-link{background:transparent;color:var(--text-2)}.note-link:hover{background:var(--surface-2);color:var(--accent-text)}.intent-note-edit button:disabled{opacity:.45;cursor:default}
.intent-note-toolbar,.note-field>header,.intent-note-edit footer,.note-compose>div,.saved-intent-note>div{display:flex;justify-content:space-between;align-items:center;gap:8px}.intent-note-toolbar{padding:8px 0 10px}.intent-note-toolbar strong{font-size:15px}.intent-note-toolbar span{display:block;color:var(--muted);font-size:12px;margin-top:3px}
.note-field{border-top:1px solid var(--border-light,var(--border));padding:7px 0 10px;min-width:0}.note-field h5{margin:0;font-size:12px;color:var(--text-2)}.has-notes h5{color:var(--accent-text)}.note-source{font-size:14px;line-height:1.65;user-select:text;min-width:0}.note-source :deep(p){margin:.2em 0}.note-source :deep(ul),.note-source :deep(ol){padding-inline-start:22px;margin:.2em 0}.note-source :deep(img),.note-source :deep(pre),.note-source :deep(.markdown-table){max-width:100%;overflow:auto}
.note-compose,.saved-intent-note{margin:8px 0 2px;padding:7px 10px;background:var(--surface-2);border-left:2px solid var(--accent);border-radius:0 6px 6px 0}.note-compose blockquote,.saved-intent-note blockquote{margin:0 0 5px;border:0;padding:0;color:var(--muted);font-size:12px;white-space:pre-wrap;max-height:7em;overflow:auto}.saved-intent-note p{font-size:14px;margin:0;white-space:pre-wrap}.saved-intent-note strong{margin-right:auto;font-size:11px;color:var(--accent-text)}.saved-intent-note>div{gap:0}.note-compose textarea{width:100%;box-sizing:border-box;padding:8px;border:1px solid var(--border);border-radius:6px;color:var(--text);background:var(--bg);font:inherit;font-size:14px;resize:vertical}.note-compose>div{justify-content:flex-end}.intent-note-edit footer{border-top:1px solid var(--border);padding:10px 0}.intent-note-edit footer span{font-size:12px;color:var(--muted)}.note-submit{background:var(--accent);color:var(--accent-contrast,#fff);font-weight:600}.note-error{color:var(--danger,var(--text));font-size:13px}
@media(max-width:767px){.intent-note-edit button,.intent-note-tools button{min-height:40px}.note-source{font-size:13.5px}.note-compose textarea{font-size:16px}}
</style>
