<script setup vapor>
import Icon from "./Icon.vue";
import { causalStateLabels } from "./host-causal-display.js";

defineProps({ relation: Object });
defineEmits(["locate"]);
</script>

<template>
  <article class="proof-relation">
    <header><strong>{{ relation.title }}</strong><small>{{ relation.group }}</small></header>
    <p v-if="relation.requirements?.length" class="related-label">对应要求 · {{ relation.requirements.slice(0, 2).join("、") }}<template v-if="relation.requirements.length > 2"> 等 {{ relation.requirements.length }} 项</template></p>
    <div class="proof-path">
      <template v-for="(node, i) in relation.nodes" :key="node.key">
        <span v-if="i" class="path-arrow" aria-hidden="true"><Icon name="right" :size="16" /></span>
        <button type="button" class="path-node" :data-state="node.state" @click="$emit('locate', node)">
          <span class="node-order">{{ node.order }}</span>
          <span class="node-label">{{ node.label }}</span>
          <small>{{ causalStateLabels[node.state] }}</small>
        </button>
      </template>
    </div>
    <p>{{ relation.limit }}</p>
  </article>
</template>

<style scoped>
.proof-relation{min-width:0;padding:14px 0;border-top:1px solid var(--border);overflow-wrap:anywhere}
header{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px;color:var(--text);font-size:14px}
small,.proof-relation p{font-weight:400;font-size:12px;color:var(--text-2)}
.related-label{margin-top:4px}
.proof-path{display:grid;grid-template-columns:minmax(0,1fr) 44px minmax(0,1fr);align-items:stretch;margin:9px 0}
.path-node{display:grid;grid-template-columns:auto minmax(0,1fr);gap:3px 10px;justify-items:start;text-align:left;padding:10px 12px;white-space:normal;border-color:var(--border);border-radius:9px;line-height:1.45;font-size:13px}
.path-node:hover:not(:disabled),.path-node:focus-visible{background:var(--accent-softer);border-color:var(--accent)}
.node-order{grid-row:span 2;align-self:center;display:grid;place-items:center;min-width:26px;height:26px;border-radius:50%;font-weight:600;background:var(--accent-soft);color:var(--accent-text)}
.node-label{min-width:0;overflow-wrap:anywhere;font-weight:600}
[data-state=failure] small{color:var(--danger)}
[data-state=invalidated] small,[data-state=unknown] small{color:var(--warn)}
.path-arrow{display:grid;align-self:center;justify-self:center;width:32px;position:relative;align-items:center;color:var(--accent)}
.path-arrow:before{content:"";height:1.5px;background:currentColor;margin-right:6px}
.path-arrow .icon-svg{position:absolute;right:0}
@container proof (max-width:470px){
  .proof-path{grid-template-columns:minmax(0,1fr);grid-template-rows:auto 30px auto}
  .path-arrow{width:23px;transform:rotate(90deg);justify-self:start;margin-left:13px}
  .path-node{grid-template-columns:auto minmax(0,1fr) auto;gap:6px;padding:9px 10px}
  .node-order{grid-row:auto}
}
</style>
