<script setup vapor>
import {computed,onBeforeUnmount,ref,shallowRef} from "vue";
import Icon from "./Icon.vue";
import ArtifactAnnotations from "./ArtifactAnnotations.vue";
import {DELIVERY} from "../../shared/artifact-annotations";
import {deliveryVersionPath,canPreviewHtml,exportTitleOf} from "./export-meta.js";
import {filesArchiveBase} from "./markdown.js";
import {readFrozenVersion,frozenVersionDocument} from "./version-export.js";
import {previewHtml,submitHtmlPreviewForm} from "./html-preview.js";
import {exportResult} from "./export-result.js";
const props=defineProps({employeeId:String,card:Object,report:Object,api:Function,exactPath:String,readOnly:Boolean});
const emit=defineEmits(["submitted"]);
const busy=ref(false),error=ref(""),exportOpen=ref(false),annotation=shallowRef(null);
let dead=false,controller,previewTab;
const E=encodeURIComponent;
const valid=()=>!dead&&!controller?.signal.aborted;
const versioned=computed(()=>!!props.report&&!!props.card?.version&&!!props.card?.task);
const stepSource=computed(()=>props.card?.stepSource&&props.card?.task);
const markdown=computed(()=>versioned.value?props.report?.text:props.card?.detail||props.card?.text||"");
const hasText=computed(()=>canPreviewHtml(markdown.value));
const path=computed(()=>versioned.value?deliveryVersionPath({employeeId:props.employeeId,taskId:props.card.task},props.card.version):"");
onBeforeUnmount(()=>{dead=true;controller?.abort();previewTab?.close();annotation.value=null;});
async function start(action){
 if(dead||busy.value)return;
 controller?.abort();controller=new AbortController();busy.value=true;error.value="";
 try{await action(controller.signal);}catch(e){if(valid())error.value=e?.message||"当前原件不可查看，请刷新。";}
 finally{if(!dead)busy.value=false;}
}
async function publication(signal){
 const card=props.card,scope={employeeId:props.employeeId,taskId:card.task};
 const params={...scope,title:exportTitleOf(card.title,"产物"),archiveBase:filesArchiveBase(scope.employeeId,scope.taskId),shouldPublish:valid};
 if(versioned.value){
  const version={id:card.version,hostAcceptance:props.report?.hostAcceptance};
  const detail=await readFrozenVersion(props.api,path.value,version,signal);
  return {...params,...frozenVersionDocument(detail,version)};
 }
 const data=await props.api(props.exactPath,"GET",undefined,{signal});
 const actual=data?.card;if(!actual||actual.key!==card.key||actual.task!==card.task||actual.stepSource!==card.stepSource)throw Error("原产物已变化，请重新打开。");
 return {...params,markdown:actual.detail||actual.text||"",referenceNotice:"本版未留存可显示的结论级依据。"};
}
function exportFormat(format){void start(async signal=>{
 const p=await publication(signal);if(!valid())return;if(!canPreviewHtml(p.markdown))throw Error("这版没有可导出的正文，请下载原附件。");
 await exportResult(format,p);if(valid())exportOpen.value=false;
});}
function preview(){
 if(dead||busy.value)return;
 // Reserve the new tab synchronously, before the exact version's fresh
 // authorized read. No fallback to another version when access changed.
 const tab=window.open("","_blank");if(!tab){error.value="浏览器拦截了预览窗口，请允许弹窗后重试。";return;}
 previewTab=tab;tab.opener=null;tab.document.title="正在打开原件";tab.document.body.textContent="正在读取所选版本…";
 void start(async signal=>{
  try{
   const p=await publication(signal);if(!valid()||tab.closed){tab.close();return;}
   if(!canPreviewHtml(p.markdown))throw Error("这版没有可预览的正文。");
   await previewHtml(p,{submitForm:(fields,options)=>submitHtmlPreviewForm(fields,{...options,target:"_self",ownerDocument:tab.document})});
   if(previewTab===tab)previewTab=undefined;
  }catch(e){tab.close();if(previewTab===tab)previewTab=undefined;throw e;}
 });
}
const annotationPath=computed(()=>versioned.value?path.value+"/annotations":stepSource.value?"/employees/"+E(props.employeeId)+"/tasks/"+E(props.card.task)+"/artifacts/annotations/"+E(props.card.stepSource):"");
function openNotes(){void start(async signal=>{
 const result=await props.api(annotationPath.value,"GET",undefined,{signal});if(!valid())return;
 if(result?.task?.id!==props.card.task||versioned.value&&result.version!==props.card.version||!versioned.value&&result.source!==props.card.stepSource)throw Error("所选原件已变化，请重新打开。");
 annotation.value=result;exportOpen.value=false;
});}
async function annotate(_action,review){
 if(!annotation.value||!annotation.value.writable||props.readOnly||dead)throw Error("当前无批注权限。");
 let result;
 if(versioned.value)result=await props.api(annotationPath.value,"POST",review);
 else result=await props.api("/employees/"+E(props.employeeId)+"/control","POST",{id:props.card.task,action:"annotate",review:{...review,target:annotation.value.target,expectedStepSource:annotation.value.source}});
 if(dead)throw Error("所选原件已变化。");return result;
}
function submitted(result){annotation.value=null;emit("submitted",result);}
</script>
<template>
 <div v-if="hasText||annotationPath" class="publication-actions" aria-label="当前产物操作">
  <div class="publication-action-row">
   <button v-if="hasText" type="button" class="ghost" :disabled="busy" @click="preview"><Icon name="external" :size="16"/>HTML 预览</button>
   <button v-if="hasText" type="button" class="ghost" :aria-expanded="exportOpen" :disabled="busy" @click="exportOpen=!exportOpen"><Icon name="download" :size="16"/>导出</button>
   <button v-if="annotationPath" type="button" class="ghost" :disabled="busy" @click="openNotes"><Icon name="edit" :size="16"/>{{readOnly?"查看批注":"批注"}}</button>
  </div>
  <div v-if="exportOpen" class="publication-export" role="menu" aria-label="导出格式">
   <button v-for="format in ['html','pdf','docx','xlsx']" :key="format" type="button" role="menuitem" :disabled="busy" @click="exportFormat(format)">{{format.toUpperCase()}}</button>
  </div>
  <p v-if="error" class="publication-error" role="alert">{{error}}</p>
  <ArtifactAnnotations v-if="annotation" :task="annotation.task" :targets="versioned?[DELIVERY]:[0]" :employee-id="employeeId"
   :readonly="readOnly||!annotation.writable" :act="annotate" :save-only="versioned" :allow-save="!versioned" :source-label="card.title"
   @close="annotation=null" @submitted="submitted"/>
 </div>
</template>
<style scoped>
.publication-actions{min-width:0;max-width:100%;flex:0 1 auto;margin-inline-start:auto}
.publication-action-row,.publication-export{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:4px}
.publication-action-row button{min-height:44px;max-width:100%;padding-inline:8px;display:inline-flex;align-items:center;gap:5px}
.publication-export button{min-height:40px}
.publication-error{font-size:13px;color:var(--danger);margin:4px 0;overflow-wrap:anywhere}
</style>
