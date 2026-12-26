<script setup vapor>
import { computed, ref, useId, watch } from "vue";
import Icon from "./Icon.vue";
import ProofRelation from "./ProofRelation.vue";
import { causalKindLabels, causalStateLabels } from "./host-causal-display.js";
import { hostProcessText } from "./host-proof-display.js";

const props = defineProps({
  display: Object, relations: Array, missing: Number, filterFact: Object, fragmentRefs: Array,
  facts: Array, canRead: Boolean, selectedEvent: Number, busy: Boolean,
});
const emit = defineEmits(["read-proof", "clear-filter"]);
const records = ref(null), limit = ref(5);
const visible = computed(() => props.filterFact
  ? props.relations.filter(row => Array.isArray(props.filterFact.relationProofRefs)
    ? props.filterFact.relationProofRefs.includes(row.proofRef) : row.proofRef === props.filterFact.proofRef)
  : props.relations);
watch(() => [props.display, props.filterFact], () => {
  limit.value = 5;
  if (records.value) records.value.open = !props.relations.length;
});
const prefix = useId();
// One receipt may be shared by requirements with different excerpts.
const eligible = computed(() => {
  const grants = new Map();
  for (const fact of props.facts || []) {
    const ref = fact?.proofRef;
    if (typeof ref !== "string" || !ref) continue;
    grants.set(ref, grants.has(ref) ? {proofRef: ref} : fact);
  }
  return grants;
});
const eventId = key => prefix + "-causal-" + key;
function focusEndpoint(target) {
  if (!target) return;
  const el = document.getElementById(eventId(target.key));
  if (!el) return;
  records.value.open = true;
  el.focus({preventScroll:true});
  el.scrollIntoView({block:"nearest"});
}
function readProof(event) {
  if (!props.canRead || !eligible.value.has(event.proofRef)) return;
  // A node can serve several different fragment quotations. For these
  // refs (also after clearing a group filter), open its own raw record only.
  const fragment = Array.isArray(props.filterFact?.relationProofRefs) || props.fragmentRefs?.includes(event.proofRef);
  const fact = fragment ? {proofRef:event.proofRef} : props.filterFact?.proofRef === event.proofRef
    ? props.filterFact : eligible.value.get(event.proofRef);
  emit("read-proof", {key:event.key, fact});
}
</script>

<template>
  <section class="host-causal-index" aria-label="本版因果链">
    <div v-if="display" class="causal-body">
      <div v-if="filterFact" class="causal-filter">
        <strong>{{ filterFact.label }}</strong>
        <button type="button" class="sm ghost" @click="emit('clear-filter')">显示全部关联</button>
      </div>
      <template v-if="visible.length">
        <p class="causal-intro">箭头表示已记录的先后关联，不能单凭它判断原因。点选节点可查看记录。</p>
        <ProofRelation v-for="relation in visible.slice(0, limit)" :key="relation.key" :relation="relation" @locate="focusEndpoint" />
        <button v-if="visible.length > limit" type="button" class="sm ghost" @click="limit += 12">查看更多关联（还有 {{ visible.length - limit }} 条）</button>
      </template>
      <p v-else class="causal-empty">{{ display.retained ? "本版记录之间没有可画出的完整关联。可在下方逐条查看。" : "本版没有可展示的操作记录。" }}</p>
      <p v-if="missing && !filterFact" class="causal-missing">{{ missing }} 条关联缺少可确认的记录，未画出连线。</p>
      <details ref="records" class="causal-records" :open="!relations.length">
        <summary>查看全部记录 · 本版留存 {{ display.retained }} 条</summary>
        <p class="causal-intro">编号只表示同一来源内的顺序，不同来源之间无法比较先后。</p>
        <p class="causal-coverage">
          <span v-if="display.completeness === 'recorded_subset'">只保留了部分历史记录</span>
          <span v-else>本版记录</span>
          <span v-if="display.total !== null"> · 共 {{ display.total }} 条</span>
          <span v-else> · 原始总量未知</span>
          <span v-if="display.omitted !== null"> · {{ display.omitted }} 条未纳入本版</span>
          <span v-else> · 未纳入数量未知</span>
          <span v-if="display.unrendered"> · {{ display.unrendered }} 条格式不可读取</span>
        </p>
        <section v-for="group in display.groups" :key="group.key" class="causal-source" :aria-label="group.label">
          <h4>{{ group.label }} <span>{{ group.events.length }} 条</span></h4>
          <ol class="causal-events">
            <li v-for="event in group.events" :id="eventId(event.key)" :key="event.key" tabindex="-1" class="causal-event" :data-state="event.state">
              <div class="causal-event-heading">
                <span class="causal-order">第 {{ event.order }} 条</span>
                <span class="causal-kind">{{ causalKindLabels[event.kind] }}</span>
                <strong class="causal-state">{{ causalStateLabels[event.state] }}</strong>
              </div>
              <p class="causal-label">{{ event.label }}</p>
              <p v-if="hostProcessText(event.processResult)" class="causal-label">{{ hostProcessText(event.processResult) }}</p>
              <ul v-if="event.edges.length" class="causal-relations">
                <li v-for="edge in event.edges" :key="edge.kind" class="causal-relation">
                  <span class="relation-type">{{ edge.label }}：</span>
                  <button v-if="edge.target" type="button" class="link causal-endpoint" @click="focusEndpoint(edge.target)">
                    第 {{ edge.target.order }} 条 · {{ edge.target.label }}
                  </button>
                  <span v-else class="causal-unavailable">{{ edge.missing }}</span>
                </li>
              </ul>
              <button v-if="canRead && eligible.has(event.proofRef)" type="button" class="sm ghost causal-proof"
                :aria-expanded="selectedEvent === event.key" :disabled="busy && selectedEvent === event.key"
                @click="readProof(event)">{{ selectedEvent === event.key ? "收起原始回执" : "查看原始回执" }}</button>
              <slot v-if="selectedEvent === event.key" name="source" />
            </li>
          </ol>
        </section>
      </details>
    </div>
    <p v-else class="causal-empty">本版未留存关联记录，无法绘制关联图。</p>
  </section>
</template>

<style scoped>
.host-causal-index{min-width:0;overflow-wrap:anywhere}
.causal-filter{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;background:var(--accent-soft);padding:8px 10px;border-radius:8px;color:var(--accent-text)}
.causal-filter button{color:inherit}
.causal-records{min-width:0;margin-top:8px}
.causal-records summary{color:var(--text);font-size:13px;font-weight:500;padding:9px 0}
.causal-missing{color:var(--warn);margin:7px 0}
.causal-event:focus{outline:2px solid var(--accent);background:var(--accent-softer)}
.causal-body{font-size:12px;color:var(--text-2);line-height:1.55;min-width:0}
.causal-intro,.causal-coverage,.causal-empty{margin:9px 0;overflow-wrap:anywhere;color:var(--text-2);font-size:12px;line-height:1.55}
.causal-coverage{padding:7px 9px;border-radius:6px;background:var(--surface-2)}
.causal-source{min-width:0;margin:12px 0}.causal-source h4{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin:0 0 6px;font-size:12px;color:var(--text)}
.causal-source h4 span{font-weight:400;color:var(--muted)}.causal-events,.causal-relations{list-style:none;margin:0;padding:0;min-width:0}
.causal-event{border:1px solid var(--border);border-radius:7px;padding:8px 10px;margin-bottom:5px;min-width:0;background:var(--surface)}
.causal-event:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.causal-event-heading{display:flex;flex-wrap:wrap;align-items:center;gap:5px 7px;min-width:0}
.causal-order,.causal-kind{font-size:11px;color:var(--muted)}
.causal-state{font-size:11px;color:var(--text-2);font-weight:600}
.causal-event[data-state="failure"] .causal-state,.causal-event[data-state="invalidated"] .causal-state,.causal-event[data-state="unknown"] .causal-state{color:var(--warn)}
.causal-label{margin:5px 0 0;color:var(--text);overflow-wrap:anywhere;min-width:0}
.causal-relations{margin-top:6px;border-top:1px dashed var(--border);padding-top:5px}
.causal-relation{display:flex;flex-wrap:wrap;gap:2px 5px;min-width:0;margin:3px 0}
.relation-type{color:var(--muted);overflow-wrap:anywhere}.causal-unavailable{color:var(--warn);overflow-wrap:anywhere;min-width:0}
.causal-endpoint{max-width:100%;min-width:0;overflow-wrap:anywhere;white-space:normal;text-align:left;padding:0;font-size:12px}
.causal-proof{margin-top:6px}
</style>
