<script setup vapor>
import {computed} from "vue";
import MessageText from "./MessageText.vue";
const props=defineProps({card:Object});
const fields=computed(()=>Array.isArray(props.card?.intentFields)?props.card.intentFields:[]);
const primary=field=>field.label==="验收标准";
const longSecondary=field=>!primary(field)&&(Array.from(field.value||"").length>280||(field.value||"").split("\n").length>6);
const richGoal=computed(()=>/[\r\n`*_<>{}\[\]]/.test(props.card?.title||""));
</script>
<template>
 <div class="intent-original">
  <div v-if="!card.current||richGoal" class="intent-goal" data-note-label="目标">
   <small>{{card.current?"当前目标":"历史目标"}}</small>
   <MessageText :text="card.title" report/>
  </div>
  <div v-if="fields.length" class="intent-fields">
   <section v-for="field in fields" :key="field.label" :data-note-label="field.label" :class="['intent-section',{'primary':primary(field)}]">
    <details v-if="longSecondary(field)">
     <summary><span>{{field.label}}</span><small>展开全文</small></summary>
     <MessageText :text="field.value" report/>
    </details>
    <template v-else>
     <h5>{{field.label}}</h5>
     <MessageText :text="field.value" report/>
    </template>
   </section>
  </div>
  <MessageText v-else :text="card.detail" report/>
 </div>
</template>
<style scoped>
.intent-original{min-width:0;line-height:1.65;color:var(--text);padding:8px 0 4px;overflow-wrap:anywhere}
.intent-goal{display:grid;gap:2px;padding:0 0 11px;margin-bottom:8px;border-bottom:1px solid var(--border-light,var(--border));font-size:15px;font-weight:600}
.intent-goal small{font-size:11px;font-weight:500;color:var(--muted)}
.intent-fields{display:grid;gap:0;min-width:0}
.intent-section{min-width:0;padding:9px 0;border-bottom:1px solid var(--border-light,var(--border))}
.intent-section:last-child{border-bottom:0;padding-bottom:0}
.intent-section.primary{border:0;border-radius:8px;background:var(--surface-2);padding:10px 12px;margin-bottom:4px}
.intent-section h5{font-size:12px;color:var(--text-2);font-weight:650;line-height:1.45;margin:0 0 4px}
.intent-section.primary h5{color:var(--accent-text)}
.intent-section details summary{display:flex;align-items:center;justify-content:space-between;gap:5px;min-height:36px;cursor:pointer;font-size:13px;font-weight:600;color:var(--text-2)}
.intent-section details summary small{font-size:11px;font-weight:400;color:var(--muted)}
.intent-original :deep(.markdown-body){font-size:14px;line-height:1.65;min-width:0;max-width:100%;overflow-wrap:anywhere}
.intent-original :deep(.markdown-body > :first-child){margin-top:0}
.intent-original :deep(.markdown-body > :last-child){margin-bottom:0}
.intent-original :deep(.markdown-body p){margin:0 0 9px}
.intent-original :deep(.markdown-body ul),.intent-original :deep(.markdown-body ol){padding-inline-start:20px;margin:6px 0}
.intent-original :deep(.markdown-body pre),.intent-original :deep(.markdown-body table){max-width:100%;overflow:auto}
.intent-original :deep(.markdown-body a){overflow-wrap:anywhere}
@media(max-width:767px){.intent-original{padding-top:6px}.intent-section.primary{padding:8px 10px}.intent-section{padding:8px 0}.intent-original :deep(.markdown-body){font-size:13.5px}}
</style>
