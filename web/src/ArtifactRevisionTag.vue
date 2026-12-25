<script setup vapor>
import { computed } from "vue";
const props=defineProps({revision:Number,latestRevision:Number});
const historical=computed(()=>props.revision>0&&props.latestRevision>props.revision);
</script>
<template><span v-if="revision && latestRevision" class="artifact-revision-tag" :class="{historical}">V{{ revision }} · {{ historical ? '历史版本 · 已被 V' + latestRevision + ' 替代' : '最新版' }}</span></template>
<style scoped>
.artifact-revision-tag{font-size:11px;font-weight:650;color:var(--accent-text);border:1px solid var(--accent);background:var(--accent-softer);border-radius:5px;padding:1px 6px;overflow-wrap:anywhere;max-width:100%;}
.artifact-revision-tag.historical{font-weight:400;border-color:var(--border);background:var(--surface-2);color:var(--text-2);}
</style>
