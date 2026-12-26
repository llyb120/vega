<script setup vapor>
import {computed} from "vue";
const props=defineProps({issues:Object,canSeeVersion:Boolean});
const items=computed(()=>props.issues?.items?.slice(0,2)||[]);
const remaining=computed(()=>props.issues?.total===null
  ? Math.max(0,(props.issues?.items?.length||0)-items.value.length)
  : Math.max(0,(props.issues?.total||0)-items.value.length));
</script>
<template>
  <div v-if="items.length" class="chat-delivery-gaps" aria-label="依据待核对或有限制">
    <strong>依据待核对或有限制</strong>
    <ul><li v-for="issue in items" :key="issue.id"><span>{{ issue.label }}</span><small>{{ issue.stateLabel }}<template v-if="issue.state === 'unknown' && ['invalidated','self_produced'].includes(issue.reason)"> · {{ issue.reasonLabel }}</template></small></li></ul>
    <small v-if="remaining>0">另{{ issues.total === null ? '至少 ' : ' ' }}{{ remaining }} 项{{ canSeeVersion ? '，见本版详情' : '未在此摘要展开' }}</small>
  </div>
</template>
<style scoped>
.chat-delivery-gaps{margin:8px 0 4px;padding:6px 9px;border-left:2px solid var(--border-strong);font-size:12px;line-height:1.5;color:var(--text-2);min-width:0;overflow-wrap:anywhere}
.chat-delivery-gaps strong{font-size:12px;font-weight:600;color:var(--text)}.chat-delivery-gaps ul{list-style:none;margin:3px 0;padding:0}.chat-delivery-gaps li{display:flex;gap:4px 8px;flex-wrap:wrap;align-items:baseline;margin:2px 0}.chat-delivery-gaps li>span{min-width:0;flex:1;overflow-wrap:anywhere}.chat-delivery-gaps small{color:var(--muted);font-size:11px}
</style>
