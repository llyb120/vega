<script setup vapor>
import { ref, watch } from "vue";
import ProofExcerpt from "./ProofExcerpt.vue";

const props = defineProps({ results:Object, reader:Object });
const limit = ref(5);
// Old snapshots did not distinguish a sentence from a table value. Preserve
// the requirement as context even for a solitary figure such as “8 元”.
const needsContext = row => row.surface !== "line" && row.label !== row.title;
watch(() => props.results, () => {limit.value = 5;});
</script>

<template>
  <ul v-if="results.groups.length" class="proof-conclusion-list">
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
        <blockquote v-if="row.claim && row.quote && !row.same" class="proof-evidence">
          <small>{{ row.basis }}</small>{{ row.quote }}
        </blockquote>
        <p v-if="row.limit" class="limit">{{ row.limit }}</p>
        <div v-if="row.ref" class="proof-tools">
          <ProofExcerpt :item="row" :reader="reader" scope="answer" />
        </div>
      </article>
    </li>
  </ul>
  <button v-if="results.groups.length > limit" type="button" class="sm ghost proof-more" @click="limit += 12">继续查看（还有 {{ results.groups.length - limit }} 项）</button>
</template>

<style scoped>
.proof-conclusion-list{list-style:none;padding:0;margin:0}
.proof-conclusion,.answer{min-width:0;overflow-wrap:anywhere}
.proof-conclusion+.proof-conclusion,.answer+.answer{border-top:1px solid var(--border)}
.answer{padding:13px 0 10px}
.group-title{padding-top:10px}
.proof-card-heading{display:flex;align-items:baseline;justify-content:space-between;gap:6px 12px;flex-wrap:wrap}
.proof-card-heading strong{flex:1 1 12em;min-width:0}
strong{color:var(--text);line-height:1.6;font-size:14px;white-space:pre-wrap;font-weight:600}
.fact-state{font-size:12px;font-weight:500;background:var(--accent-soft);color:var(--accent-text);border-radius:5px;padding:2px 7px}
[data-tone=met]{background:var(--ok-soft);color:var(--ok)}
[data-tone=warn]{background:var(--warn-soft);color:var(--warn)}
[data-tone=failed]{background:var(--danger-soft);color:var(--danger)}
.context,.limit{margin:5px 0 0;color:var(--text-2)}
blockquote{margin:7px 0 0;padding:7px 11px;color:var(--text);border-left:2px solid var(--border);white-space:pre-wrap;font-size:13px}
small{display:block;color:var(--text-2);font-size:12px;margin-bottom:3px}
.proof-tools{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 16px;margin-top:3px}
.proof-tools :deep(.result-source:has(.proof-slice)){flex-basis:100%}
@container proof (max-width:520px){
  .proof-tools :deep(.proof-source){min-height:36px}
  .proof-card-heading strong{flex-basis:100%}
}
</style>
