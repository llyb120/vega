<script setup vapor>
import { computed, ref, watch } from "vue";
import Icon from "./Icon.vue";
import ProofExcerpt from "./ProofExcerpt.vue";

const props = defineProps({ results:Object, reader:Object, graph:Boolean, filterKey:String, versionDetail:Boolean });
defineEmits(["trace", "reset"]);
const limit = ref(5);
const paths = computed(() => props.filterKey ? props.results.paths.filter(row =>
  row.key === props.filterKey || row.premises.some(p => p.key === props.filterKey)) : props.results.paths);
// Old snapshots did not distinguish a sentence from a table value. Preserve
// the requirement as context even for a solitary figure such as “8 元”.
const needsContext = row => row.surface !== "line" && row.label !== row.title;
const entries = computed(() => props.graph ? paths.value : props.results.groups);
watch(() => [props.results, props.filterKey], () => {limit.value = 5;});
</script>

<template>
  <section v-if="graph" class="result-graph" aria-label="证据与结论的关系">
    <div v-if="filterKey" class="result-filter">
      <strong>与这句结论有关的依据和推断</strong>
      <button type="button" class="sm ghost" @click="$emit('reset')">显示全部</button>
    </div>
    <p v-if="!paths.length" class="facts-empty">本版没有保存可逐句核对的证据关系，无法还原推导过程。</p>
    <article v-for="row in paths.slice(0,limit)" :key="row.key" class="result-path">
      <div v-if="row.same && !row.finding && !row.premises.length" class="literal">
        <small>{{ row.badge }}<template v-if="needsContext(row)"> · {{ row.label }}</template></small>
        <strong>{{ row.claim }}</strong>
        <p v-if="row.limit">{{ row.limit }}</p>
        <ProofExcerpt :item="row" :reader="reader" scope="basis" />
      </div>
      <template v-else>
        <div class="premises">
          <template v-for="(p,i) in row.premises" :key="p.key">
            <span v-if="i" class="together" aria-label="以及">＋</span>
            <div class="basis-node">
              <small>前提 {{ i+1 }} · {{ p.badge }}<template v-if="!p.surface && needsContext(p)"> · {{ p.label }}</template></small>
              <strong>{{ p.claim }}</strong>
              <p v-if="p.surface === 'table_cell'">{{ p.label }} · 需结合表格行列理解</p>
              <blockquote v-if="p.quote && !p.same">{{ p.quote }}</blockquote>
              <ProofExcerpt :item="p" :reader="reader" :scope="'premise:'+row.key" />
            </div>
          </template>
          <span v-if="row.premises.length && row.linked" class="together" aria-label="以及">＋</span>
          <div v-if="!row.premises.length || row.linked" class="basis-node">
            <small>{{ row.premises.length ? '另有引文' : row.basis }}</small>
            <p v-if="row.quote" class="source-quote">{{ row.quote }}</p>
            <p v-else-if="!reader.available">本版未展示原文摘录。</p>
            <ProofExcerpt :item="row" :reader="reader" scope="basis" />
          </div>
        </div>
        <div class="inference" :class="{dashed:!row.checkOnly}">
          <span>{{ row.edge }}</span><i aria-hidden="true"></i>
        </div>
        <div class="result-node" :data-tone="row.tone">
          <small>{{ row.premises.length ? '推断的结论' : row.checkOnly ? row.finding : '报告原句' }}</small>
          <strong>{{ row.checkOnly ? row.label : row.claim }}</strong>
          <p v-if="row.finding && !row.checkOnly">核对项 · {{ row.label }}（{{ row.finding }}）</p>
          <p v-if="!row.finding && needsContext(row)">{{ row.label }}<template v-if="row.surface==='table_cell'"> · 需结合表格行列理解</template></p>
          <p v-if="row.limit">{{ row.limit }}</p>
        </div>
      </template>
    </article>
    <details v-if="!filterKey && results.unsupported.length" class="unpaired">
      <summary>缺少依据的结论 · {{ results.unsupported.length }} 句</summary>
      <p v-for="row in results.unsupported" :key="row.key"><template v-if="row.label!==row.claim">{{ row.label }} · </template>{{ row.claim }}</p>
    </details>
  </section>
  <ul v-else-if="results.groups.length" class="proof-conclusion-list">
    <li v-for="group in results.groups.slice(0,limit)" :key="group.id" class="proof-conclusion">
      <p v-if="group.items.length>1" class="group-title">{{ group.label }}</p>
      <article v-for="row in group.items" :key="row.key" class="answer" :class="{assertion:!!row.surface}">
        <div class="proof-card-heading">
          <strong :class="row.claim ? 'proof-report-claim' : 'proof-evidence'">{{ row.title }}</strong>
          <span class="fact-state" :data-tone="row.tone">{{ row.badge }}</span>
        </div>
        <p v-if="!row.surface && needsContext(row) && !row.finding" class="context">{{ group.label }}</p>
        <p v-if="row.surface==='table_cell'" class="context"><template v-if="group.items.length===1">{{ group.label }} · </template>需结合表格行列理解</p>
        <p v-if="row.finding && row.claim" class="context">核对项 · {{ group.label }}（{{ row.finding }}）</p>
        <p v-if="row.finding && !row.claim && row.quote" class="context">核对项 · {{ group.label }}</p>
        <ul v-if="row.premises.length" class="grounds">
          <li v-for="p in row.premises" :key="p.key"><template v-if="needsContext(p)">{{ p.label }} · </template>{{ p.claim }}</li>
        </ul>
        <blockquote v-if="row.claim && row.quote && !row.same" class="proof-evidence">
          <small>{{ row.basis }}</small>{{ row.quote }}
        </blockquote>
        <p v-if="row.limit" class="limit">{{ row.limit }}</p>
        <div v-if="row.ref || row.path" class="proof-tools">
          <ProofExcerpt :item="row" :reader="reader" scope="answer" />
          <button v-if="versionDetail && row.path" class="sm ghost proof-graph-link" type="button" @click="$emit('trace',row.key)">
            <Icon name="graph" :size="14" />查看推导
          </button>
        </div>
      </article>
    </li>
  </ul>
  <button v-if="entries.length > limit" type="button" class="sm ghost proof-more" @click="limit += 12">继续查看（还有 {{ entries.length - limit }} 项）</button>
</template>

<style scoped>
.proof-conclusion-list{list-style:none;padding:0;margin:0}
.proof-conclusion,.answer,.result-graph,.result-path,.premises,.basis-node,.result-node{min-width:0;overflow-wrap:anywhere}
.proof-conclusion+.proof-conclusion,.answer+.answer,.result-path+.result-path{border-top:1px solid var(--border)}
.answer{padding:13px 0 10px}
.group-title{padding-top:10px}
.proof-card-heading,.result-filter{display:flex;align-items:baseline;justify-content:space-between;gap:6px 12px;flex-wrap:wrap}
.proof-card-heading strong{flex:1 1 12em;min-width:0}
strong,.source-quote{color:var(--text);line-height:1.6;font-size:14px;white-space:pre-wrap;font-weight:600}
.fact-state{font-size:12px;font-weight:500;background:var(--accent-soft);color:var(--accent-text);border-radius:5px;padding:2px 7px}
[data-tone=met]{background:var(--ok-soft);color:var(--ok)}
[data-tone=warn]{background:var(--warn-soft);color:var(--warn)}
[data-tone=failed]{background:var(--danger-soft);color:var(--danger)}
.context,.limit,.result-node p{margin:5px 0 0;color:var(--text-2)}
blockquote,.grounds{margin:7px 0 0;padding:7px 11px;color:var(--text);border-left:2px solid var(--border);white-space:pre-wrap;font-size:13px}
.grounds{padding-left:25px;background:var(--surface-2)}
small{display:block;color:var(--text-2);font-size:12px;margin-bottom:3px}
.proof-tools{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 16px;margin-top:3px}
.proof-tools button,.result-filter button{color:var(--accent-text);padding:4px 0;min-height:32px}
.proof-tools :deep(.result-source:has(.proof-slice)){flex-basis:100%}
.result-filter{padding:6px 0}
.result-path{display:grid;grid-template-columns:minmax(0,1fr) 82px minmax(0,1fr);align-items:center;padding:15px 0}
.literal{grid-column:1/-1;min-width:0;padding:10px 12px 4px;background:var(--surface-2);border-radius:8px}
.basis-node,.result-node{background:var(--surface-2);border-radius:9px;padding:12px 14px}
.basis-node:has(.result-source){padding-bottom:5px}
.basis-node blockquote{padding-block:1px}
.source-quote{font-weight:400}
.together{display:block;text-align:center;font-size:16px;line-height:1.4;color:var(--text-2)}
.result-node{background:var(--accent-softer);color:var(--accent-text)}
.result-node small{color:inherit;font-weight:600}
.result-node[data-tone=failed]{background:var(--danger-soft);color:var(--danger)}
.result-node[data-tone=warn]{background:var(--warn-soft);color:var(--warn)}
.result-node[data-tone=met]{background:var(--ok-soft);color:var(--ok)}
.inference{position:relative;display:grid;align-items:center;justify-items:center;color:var(--accent-text)}
.inference span{position:absolute;bottom:5px}
.inference i{width:calc(100% - 12px);border-top:1.5px solid;position:relative}
.inference i:after{content:"";width:6px;height:6px;border-right:1.5px solid;border-bottom:1.5px solid;position:absolute;right:0;top:-4px;transform:rotate(-45deg)}
.inference.dashed i{border-style:dashed;border-width:1.5px 0 0}
.unpaired{padding:10px 0;color:var(--warn)}
.unpaired summary{cursor:pointer}
.unpaired p,.facts-empty{padding:8px 0;color:var(--text-2)}
@container proof (max-width:520px){
  .result-path{grid-template-columns:minmax(0,1fr);padding:12px 0}
  .inference{height:42px}
  .inference span{left:calc(50% + 12px);bottom:auto}
  .inference i{width:32px;transform:rotate(90deg)}
  .proof-tools button,.proof-tools :deep(.proof-source){min-height:36px}
  .proof-card-heading strong{flex-basis:100%}
}
</style>
