<script setup vapor>
import { computed } from "vue";
import { validReportCitationGap,reportCitationGapLabels } from "../../shared/host-delivery-proof";
const props=defineProps({gaps:Array});
const rows=computed(()=>(Array.isArray(props.gaps)?props.gaps:[]).slice(0,64).filter(validReportCitationGap));
</script>
<template>
  <details v-if="rows.length" class="report-source-gaps" aria-label="未找到可追溯依据">
    <summary><span>未找到可追溯依据</span><small>{{rows.length}} 条</small></summary>
    <p>仅列报告已明确提交但本版未找到依据的结论，不代表结论错误，也不计入需求覆盖率。</p>
    <ol><li v-for="g in rows" :key="g.claimId">{{g.text}}<small>{{reportCitationGapLabels[g.reason]}}</small></li></ol>
  </details>
</template>
<style scoped>
.report-source-gaps{min-width:0;overflow-wrap:anywhere;border-top:1px solid var(--border,#dfe3eb);padding-top:.5em;margin:.85em 0 .25em;font-size:13px;color:var(--text,#263247)}
.report-source-gaps summary{display:flex;align-items:center;gap:.65em;min-height:32px;width:fit-content;cursor:pointer;font-weight:600}
.report-source-gaps summary::before{content:"›";color:var(--muted,#68768b);font-size:1.2em}
.report-source-gaps[open] summary::before{transform:rotate(90deg)}
.report-source-gaps summary:focus-visible{outline:2px solid var(--accent,#345bc4);outline-offset:2px}
.report-source-gaps small,.report-source-gaps p{font-weight:400;color:var(--muted,#64748b);line-height:1.55}
.report-source-gaps ol{list-style:none;padding:0;margin:.35em 0}.report-source-gaps li{padding:.45em 0;border-bottom:1px solid var(--border,#e8ebf1);line-height:1.5}
.report-source-gaps li small{display:block;margin-top:.15em}
</style>
