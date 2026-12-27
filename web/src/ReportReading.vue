<script setup vapor>
import {computed,nextTick,onBeforeUnmount,onMounted,ref,shallowRef,useId,watch} from "vue";
import MessageText from "./MessageText.vue";
import ReportSourceGaps from "./ReportSourceGaps.vue";
import {reportReadingModel,readingView,publishedSummaryItem,exactSourceExcerpt,reportLocationNotice} from "./report-reading.js";
import {deliveryVersionPath} from "./export-meta.js";

const props=defineProps({text:String,summary:String,detail:Object,versionId:String,employeeId:String,taskId:String,groupId:String,api:Function,archiveBase:String,verificationMedia:Array,annotateImage:Function});
const projection=computed(()=>reportReadingModel(props.detail,props.versionId));
const view=computed(()=>readingView(projection.value,props.text));
const locationNotice=computed(()=>reportLocationNotice(props.detail,props.versionId));
const summaryItem=computed(()=>publishedSummaryItem(projection.value,props.summary));
const summaryButton=ref(null);
onMounted(()=>{if(props.summary&&(summaryItem.value?.note||summaryItem.value?.bases.length))void openItem(summaryItem.value,summaryButton.value);});
const dialog=ref(null),selected=shallowRef(null),analysisNote=shallowRef(null),quote=ref(""),busy=ref(false),error=ref(""),preface=useId();
const identicalPremise=computed(()=>!!quote.value&&selected.value?.bases.find(b=>b.note===analysisNote.value&&b.text===quote.value));
let abort,focusBack;
function resetSource(){abort?.abort();abort=undefined;analysisNote.value=null;quote.value="";busy.value=false;error.value="";}
function clear(){resetSource();selected.value=null;if(dialog.value?.open)dialog.value.close();focusBack?.isConnected&&focusBack.focus?.({preventScroll:true});focusBack=undefined;}
watch([view,summaryItem,()=>props.versionId,()=>props.taskId,()=>props.employeeId,()=>props.groupId,()=>props.api],clear,{flush:"sync"});
onBeforeUnmount(clear);
async function inspect(note){
  resetSource();analysisNote.value=note;
  if(!props.api||!props.employeeId||!props.taskId||!props.versionId){error.value="当前无法打开原始摘录。";return;}
  const c=abort=new AbortController();busy.value=true;
  try{
    const path=deliveryVersionPath(props,props.versionId)+"/proof?"+new URLSearchParams({ref:note.ref,offset:"0"});
    const page=await props.api(path,"GET",undefined,{signal:c.signal});
    if(c!==abort||c.signal.aborted)return;
    quote.value=exactSourceExcerpt(page,note);
    if(!quote.value)error.value="没有可显示的对应摘录；不能用整段记录替代。";
  }catch{if(c===abort&&!c.signal.aborted)error.value="原始摘录已不可用，或当前无权查看。";}
  finally{if(c===abort)busy.value=false;}
}
async function open(index,button,initialNumber){
  return openItem(view.value?.items[index],button,initialNumber);
}
async function openItem(item,button,initialNumber){
  if(!item)return;
  resetSource();selected.value=item;focusBack=button;
  await nextTick();if(selected.value!==item)return;
  if(!dialog.value?.open)dialog.value?.showModal?.();
  if(item.note)void inspect(item.note);
  else if(initialNumber){const b=item.bases.find(p=>p.note.n===initialNumber);if(b)void inspect(b.note);}
}
</script>
<template>
  <div class="report-reading">
    <template v-if="summary">
      <button v-if="summaryItem?.note||summaryItem?.bases.length" ref="summaryButton" type="button" class="matter-citation" @click="openItem(summaryItem,$event.currentTarget)">{{summaryItem.note ? ('['+summaryItem.note.n+'] '+summaryItem.note.kind) : '查看推断依据'}}</button>
      <small v-else class="summary-gap">{{summaryItem?.gap || '本版没有可直接对应这句话的依据。'}}</small>
    </template>
    <MessageText v-else :text="text" report :reading-marks="view?.marks" :archive-base="archiveBase" :verification-media="verificationMedia" :annotate-image="annotateImage" @reading-note="open" />
    <small v-if="!summary && locationNotice" class="summary-gap">{{locationNotice}}</small>
    <details v-if="!summary && view?.sources.length" class="reading-bibliography">
      <summary><span>参考依据</span><span class="bib-count">{{view.sources.length}} 条依据</span></summary>
      <ol><li v-for="s in view.sources" :key="s.n"><button type="button" @click="open(s.idx,$event.currentTarget,s.n)"><span class="bib-number">[{{s.n}}]</span><span><small>{{s.surface==="table_row"?"表格整行（含表头）":"报告原句"}} · 出处类型：{{s.kind}}</small>{{s.text}}<small v-if="s.quote">本版原文短引：{{s.quote}}</small><small v-else>本版未显示可核对的短引（未独立核实）。</small><small>{{s.limit}}</small></span></button></li></ol>
    </details>
    <ReportSourceGaps v-if="!summary" :gaps="view?.unverified" />
    <dialog ref="dialog" class="reading-dialog" :aria-labelledby="preface" @close="!dialog?.open && clear()" @click="$event.target===dialog && clear()">
      <article v-if="selected" class="reading-note-card">
        <header><span class="reading-kicker">{{ selected.bases.length?'推断依据':selected.surface==='table_row'?'表格整行（含表头）':selected.note?'报告引用':'依据说明' }}</span><button autofocus type="button" class="reading-close" aria-label="关闭并返回报告" @click="clear">关闭</button></header>
        <h3 :id="preface">{{selected.bases.length?"这句判断从何而来？":quote && selected.text===quote?"这句话的出处":selected.text}}</h3>
        <template v-if="selected.note">
          <div class="reading-source-heading"><b>[{{selected.note.n}}]</b>{{selected.note.kind}}</div>
          <p class="reading-limit">{{selected.note.limit}}</p>
        </template>
        <template v-else-if="selected.bases.length">
          <div class="reading-argument" aria-label="本版报告列出的推断路径">
            <div class="reading-premises"><button v-for="b in selected.bases" :key="b.text" type="button" @click="inspect(b.note)"><small>前提 · {{b.note.kind}} [{{b.note.n}}]</small>{{b.text}}</button></div>
            <span class="reading-edge"><span aria-hidden="true">→</span> 据此推断</span>
            <div class="reading-conclusion"><small>报告的判断</small>{{selected.text}}</div>
          </div>
          <p class="reading-limit">这是报告列出的推断，并非独立验证的结论。点选前提可核对摘录。</p>
        </template>
        <p v-else class="reading-limit">{{selected.gap}}</p>
        <section v-if="analysisNote" class="reading-quote">
          <small>对应的原始摘录 · [{{analysisNote.n}}]</small>
          <p v-if="busy" role="status">正在读取…</p>
          <p v-else-if="identicalPremise" class="reading-exact">原始摘录与上方前提 [{{analysisNote.n}}] 逐字一致。</p>
          <template v-else-if="quote"><small v-if="selected.text===quote">与报告原句逐字一致</small><blockquote>{{quote}}</blockquote></template>
          <p v-else-if="error" role="status">{{error}}</p>
        </section>
      </article>
    </dialog>
  </div>
</template>
<style scoped>
.matter-citation{border:0;background:transparent;color:var(--accent-text);padding:3px 0}.summary-gap{color:var(--muted)}
.report-reading{min-width:0;max-width:100%;overflow-wrap:anywhere}
.report-reading :deep(.report-note){display:inline-flex;vertical-align:super;align-items:center;justify-content:center;min-height:20px;min-width:20px;padding:0 .18em;margin-inline:.15em;border:none;border-radius:.3em;color:var(--accent,#345bc4);background:var(--accent-softer,#edf2ff);font:600 max(.78em,11px)/1.15 system-ui;cursor:pointer}
.report-reading :deep(.report-note-label){padding:0 .45em;font-size:max(.78em,11px)}
.report-reading button:focus-visible,.report-reading summary:focus-visible,.report-reading :deep(.report-note:focus-visible){outline:2px solid var(--accent,#345bc4);outline-offset:2px}
.reading-bibliography{border-top:1px solid var(--border,#dfe3eb);margin:1.15em 0 .25em;padding-top:.5em;color:var(--text,#263247);font-size:13px}
.reading-bibliography summary{cursor:pointer;display:flex;align-items:center;gap:.65em;width:fit-content;min-height:32px;font-weight:600}
.reading-bibliography summary:before{content:"›";color:var(--muted,#68768b);font-size:1.2em}
.reading-bibliography[open] summary:before{transform:rotate(90deg)}
.bib-count,.reading-limit{color:var(--muted,#616b7f);font-size:.9em;font-weight:400}
.reading-bibliography ol{list-style:none;margin:0;padding:0}.reading-bibliography button{width:100%;border:0;background:transparent;text-align:start;display:flex;align-items:baseline;gap:.8em;padding:.4em;color:inherit;cursor:pointer}
.bib-number,.reading-kicker,.reading-source-heading b{color:var(--accent,#345bc4);font-weight:650}
.reading-bibliography small{display:block;color:var(--muted,#64748b)}
.reading-dialog{padding:0;border:1px solid var(--border,#dce1ec);border-radius:16px;max-width:min(620px,calc(100vw - 24px));width:100%;max-height:82dvh;overflow:auto;box-sizing:border-box;color:var(--text,#263247);background:var(--surface,#fff);box-shadow:0 18px 65px #0002;overflow-wrap:anywhere}
.reading-dialog::backdrop{background:#18203273}.reading-note-card{padding:clamp(16px,3vw,26px);font:400 15px/1.65 system-ui}
.reading-note-card header{display:flex;justify-content:space-between;align-items:center}.reading-kicker{font-size:12px}.reading-close{border:0;background:transparent;color:var(--muted,#627083);padding:6px;cursor:pointer}
.reading-note-card h3{font-size:clamp(18px,2vw,22px);line-height:1.45;margin:.65em 0 .8em}.reading-limit{margin:.5em 0}
.reading-source-heading{display:flex;gap:.45em;font-size:13px;font-weight:600}.reading-quote{background:var(--surface-alt,#f5f7fa);padding:12px 14px;border-radius:9px;margin-top:15px}.reading-quote small,.reading-conclusion small,.reading-premises small{display:block;color:var(--muted,#64748b);font-size:12px}.reading-quote blockquote{border:0;margin:.4em 0 0;padding:0;white-space:pre-wrap}.reading-quote p{margin:.35em 0 0}
.reading-argument{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);gap:10px;align-items:center}.reading-premises{display:grid;gap:8px}.reading-premises button,.reading-conclusion{display:block;width:100%;box-sizing:border-box;text-align:start;padding:10px 12px;border:1px solid var(--border,#dce1ec);border-radius:8px;color:inherit;background:transparent;overflow-wrap:anywhere;line-height:1.5}
.reading-premises button{cursor:pointer}.reading-conclusion{background:var(--accent-softer,#edf2ff);border-color:transparent}.reading-edge{color:var(--muted,#617085);font-size:12px;display:grid;justify-items:center}
@media(max-width:600px){.reading-argument{grid-template-columns:minmax(0,1fr)}.reading-edge{justify-self:start;display:flex;gap:6px;align-items:center}.reading-edge span{transform:rotate(90deg)}.reading-dialog{max-height:78dvh}}
</style>
