<script setup vapor>
import Icon from "./Icon.vue";
defineProps({relation:Object});
</script>
<template>
  <div v-if="relation" class="proof-relation">
    <strong>{{ relation.title }}</strong>
    <div class="proof-path"><span>{{ relation.before }}</span><Icon name="right" :size="13" /><span>{{ relation.after }}</span></div>
    <small>{{ relation.limit }}</small>
  </div>
</template>
<style scoped>
.proof-relation{min-width:0;padding:5px 6px;margin:4px 0;background:var(--surface-2);border-radius:6px;color:var(--text-2);overflow-wrap:anywhere}
.proof-relation>strong{font-size:12px;color:var(--text);font-weight:600}
.proof-path{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;min-width:0;margin:2px 0;color:var(--text)}
.proof-path>span{min-width:0;max-width:100%;overflow-wrap:anywhere}
.proof-relation small{font-size:11px;color:var(--muted);overflow-wrap:anywhere}
</style>
