<script setup vapor>
import { computed, useId } from "vue";
import Icon from "./Icon.vue";
import { causalDisplay, causalKindLabels, causalStateLabels } from "./host-causal-display.js";
import { hostProcessText } from "./host-proof-display.js";

const props = defineProps({
  index: Object, facts: Array, canRead: Boolean, selectedEvent: Number, busy: Boolean, initiallyOpen: Boolean,
});
const emit = defineEmits(["read-proof"]);
const display = computed(() => causalDisplay(props.index));
const prefix = useId();
const eligible = computed(() => new Map((props.facts || []).filter(fact => typeof fact?.proofRef === "string" && fact.proofRef).map(fact=>[fact.proofRef,fact])));
const eventId = key => prefix + "-causal-" + key;
function focusEndpoint(target) {
  if (!target) return;
  const el = document.getElementById(eventId(target.key));
  if (!el) return;
  el.focus({preventScroll:true});
  el.scrollIntoView({block:"nearest"});
}
function readProof(event) {
  if (!props.canRead || !eligible.value.has(event.proofRef)) return;
  emit("read-proof",{key:event.key,fact:eligible.value.get(event.proofRef)});
}
</script>

<template>
  <details class="host-causal-index" aria-label="本版因果链" :open="initiallyOpen">
    <summary class="causal-heading">
      <Icon name="layers" :size="15" />
      <strong>因果图明细</strong>
      <span v-if="display" class="causal-count">本版留存 {{ display.retained }} 条</span>
      <span v-else class="causal-count">本版未留存</span>
    </summary>
    <div v-if="display" class="causal-body">
      <p class="causal-intro">仅展示本版冻结的宿主操作、观察与明确记录的关联。来源内先后不等于因果证明；不同来源不推断全局先后，结果不代表语义复核通过。</p>
      <p class="causal-coverage">
        <span v-if="display.completeness === 'recorded_subset'">仅有历史冻结子集</span>
        <span v-else>已保存的有界记录</span>
        <span v-if="display.total !== null"> · 宿主记录范围 {{ display.total }} 条</span>
        <span v-else> · 原始总量未知</span>
        <span v-if="display.omitted !== null"> · {{ display.omitted }} 条未纳入本版</span>
        <span v-else> · 未纳入数量未知</span>
        <span v-if="display.unrendered"> · {{ display.unrendered }} 条格式不可读取</span>
      </p>
      <p v-if="!display.retained" class="causal-empty">本版没有可展示的具体因果事件。并不表示无相关操作或已验证通过。</p>
      <section v-for="group in display.groups" :key="group.key" class="causal-source" :aria-label="group.label">
        <h4>{{ group.label }} <span>{{ group.events.length }} 条</span></h4>
        <ol class="causal-events">
          <li v-for="event in group.events" :id="eventId(event.key)" :key="event.key" tabindex="-1" class="causal-event" :data-state="event.state">
            <div class="causal-event-heading">
              <span class="causal-order">源内顺序 {{ event.order }}</span>
              <span class="causal-kind">{{ causalKindLabels[event.kind] }}</span>
              <strong class="causal-state">{{ causalStateLabels[event.state] }}</strong>
            </div>
            <p class="causal-label">{{ event.label }}</p>
            <p v-if="hostProcessText(event.processResult)" class="causal-label">{{ hostProcessText(event.processResult) }}</p>
            <ul v-if="event.edges.length" class="causal-relations">
              <li v-for="edge in event.edges" :key="edge.kind" class="causal-relation">
                <span class="relation-type">{{ edge.label }}：</span>
                <button v-if="edge.target" type="button" class="link causal-endpoint" @click="focusEndpoint(edge.target)">
                  源内顺序 {{ edge.target.order }} · {{ edge.target.label }}
                </button>
                <span v-else class="causal-unavailable">{{ edge.missing }}</span>
              </li>
            </ul>
            <button v-if="canRead && eligible.has(event.proofRef)" type="button" class="sm ghost causal-proof"
              :aria-expanded="selectedEvent === event.key" :disabled="busy && selectedEvent === event.key"
              @click="readProof(event)">{{ selectedEvent === event.key ? "收起原始回执" : "查看原始回执" }}</button>
          </li>
        </ol>
      </section>
      <slot name="source" />
    </div>
    <p v-else class="causal-empty">本版未留存可读取的因果链记录。不会依据报告正文、聊天内容或其它版本重建历史关联。</p>
  </details>
</template>

<style scoped>
.host-causal-index{min-width:0;border:1px solid var(--border);border-radius:9px;padding:10px 12px;margin:10px 0;color:var(--text);background:var(--surface)}
.causal-heading{display:flex;align-items:center;gap:7px;flex-wrap:wrap;cursor:pointer;list-style:none;font-size:13px;min-width:0}
.causal-heading:before{content:"›";font-size:16px;color:var(--muted)}.host-causal-index[open]>.causal-heading:before{transform:rotate(90deg)}
.causal-count{font-size:11px;color:var(--muted);font-weight:400}
.causal-body{font-size:12px;color:var(--text-2);line-height:1.55;min-width:0}
.causal-intro,.causal-coverage,.causal-empty{overflow-wrap:anywhere;color:var(--muted);font-size:12px;line-height:1.55}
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
