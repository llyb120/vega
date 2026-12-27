<script setup vapor>
import { computed, ref } from "vue";
import { DEMO_MATTERS, CLUB_CORRECTED } from "./tutorial-scenarios";
const emit = defineEmits(["solved"]);
const id=ref("club"), view=ref("timeline"), corrected=ref(false);
const matter=computed(()=>DEMO_MATTERS[id.value]);
const intent=computed(()=>id.value==="club" && corrected.value ? CLUB_CORRECTED : matter.value.intent);
function correct() { if (id.value==="club" && view.value==="intent") { corrected.value=true;emit("solved"); } }
</script>
<template>
  <div class="lab-flow" data-drill="matter">
    <div class="lab-switches" role="group" aria-label="切换示例事项">
      <button v-for="(item,key) in DEMO_MATTERS" :key="key" type="button" :aria-pressed="id===key" @click="id=key">{{ item.name }}</button>
    </div>
    <div class="lab-switches" role="group" aria-label="事项视图">
      <button type="button" :aria-pressed="view==='timeline'" @click="view='timeline'">时间线</button>
      <button type="button" :aria-pressed="view==='intent'" @click="view='intent'">意图</button>
    </div>
    <section class="lab-inset" aria-live="polite">
      <template v-if="view==='timeline'">
        <strong>{{ matter.name }} · {{ matter.tasks.length }} 项任务</strong>
        <ol class="lab-timeline"><li v-for="task in matter.tasks" :key="task[0]"><time>{{ task[0] }}</time> {{ task[1] }}</li></ol>
      </template>
      <template v-else>
        <strong>{{ matter.name }} · 事项意图</strong><p>{{ intent }}</p>
        <button v-if="id==='club'" type="button" :disabled="corrected" @click="correct">{{ corrected?'已改为总预算':'纠正为总预算' }}</button>
      </template>
    </section>
  </div>
</template>
