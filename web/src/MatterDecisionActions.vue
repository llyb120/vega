<script setup vapor>
import {computed} from "vue";
import TaskAssistCard from "./TaskAssistCard.vue";
import MessageText from "./MessageText.vue";
import {renderMarkdown} from "./markdown.js";
const props=defineProps({card:Object,busy:Boolean,showQuestion:Boolean});
const emit=defineEmits(["decide"]);
const draftCheck=computed(()=>props.card?.decision?.task?.waitingAssist?.reviewDraft===true);
const hasComparison=computed(()=>renderMarkdown(props.card?.text||"",{decisionTables:true}).html.includes('class="markdown-table"'));
const longQuestion=computed(()=>props.card?.decision.mode==="answer" && (draftCheck.value||(Array.from(props.card?.text||"").length>140&&!hasComparison.value)));
const summary=computed(()=>Array.from(props.card?.text||"").slice(0,90).join("").trimEnd()+"…");
</script>
<template>
 <section v-if="card?.decision" class="matter-decision-actions" :aria-label="card.decision.mode==='approval'?'回复审批':'回复原问题'">
  <template v-if="showQuestion">
   <details v-if="longQuestion" class="decision-question"><summary><template v-if="draftCheck">查看报告草稿的核验说明</template><template v-else>{{summary}} <span>完整问题</span></template></summary><MessageText :text="card.text" decision-tables /></details>
   <div v-else class="decision-question"><MessageText :text="card.text" decision-tables /></div>
  </template>
  <div v-if="card.decision.mode==='approval'" class="decision-buttons">
   <button type="button" class="primary" :disabled="busy" @click="emit('decide',card,'approve',true)">同意</button>
   <button type="button" data-decision-deny :disabled="busy" @click="emit('decide',card,'approve',false)">拒绝</button>
  </div>
  <TaskAssistCard v-else :key="card.decision.binding" compact question-shown bind-question direct-choice :task="card.decision.task" :busy="busy" @submit="emit('decide',card,'answer',$event)"/>
 </section>
</template>
<style scoped>
.matter-decision-actions{min-width:0;width:100%;color:var(--text)}
.decision-question{margin:.25rem 0 .5rem;min-width:0;max-width:100%;overflow-wrap:anywhere}
.decision-question summary{cursor:pointer}.decision-question summary span{color:var(--accent-text);white-space:nowrap;font-size:.87em}.decision-buttons{display:flex;gap:8px;align-items:center}.decision-buttons button{min-height:40px}
</style>
