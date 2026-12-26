<script setup vapor>
import {computed} from "vue";

const props = defineProps({ item:Object, scope:String, reader:Object });
const key = computed(() => props.scope + ":" + props.item.key);
const selected = computed(() => props.reader.key === key.value && props.reader.ref === props.item.ref?.proofRef);
function read(more) {
  props.reader.read(props.item.ref, more, "result", key.value);
}
</script>

<template>
  <div v-if="item.ref?.proofRef && reader.available" class="result-source">
    <button type="button" class="sm ghost proof-source" :aria-expanded="selected"
      :aria-label="selected ? '收起原始回执' : '查看原始回执'" :disabled="selected && reader.busy" @click="read(false)">{{ selected ? '收起原文' : '查看原文' }}</button>
    <div v-if="selected" class="proof-slice">
      <p v-if="reader.error" role="alert">{{ reader.error }}</p>
      <p v-else-if="reader.busy && !reader.text" role="status">正在读取原文…</p>
      <p v-if="reader.coverage === 'host_received_partial' && reader.text">仅收到部分原始内容，无法确认完整结果。</p>
      <blockquote v-if="reader.excerpt" class="proof-original-excerpt">{{ reader.excerpt }}</blockquote>
      <details v-if="reader.excerpt && reader.text" class="raw-source">
        <summary>展开原始记录</summary>
        <pre>{{ reader.text }}</pre>
        <button v-if="reader.more" type="button" class="sm" :disabled="reader.busy" @click="read(true)">读取下一段</button>
      </details>
      <template v-else>
        <pre v-if="reader.text">{{ reader.text }}</pre>
        <button v-if="reader.more" type="button" class="sm" :disabled="reader.busy" @click="read(true)">读取下一段</button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.result-source{min-width:0;overflow-wrap:anywhere}
.proof-source{color:var(--accent-text);min-height:32px;padding:4px 0}
.proof-original-excerpt,.proof-slice pre{white-space:pre-wrap;background:var(--surface);color:var(--text);padding:8px 10px;margin:5px 0;border:1px solid var(--border);border-radius:6px}
.proof-slice pre{max-height:300px;font-size:12px;overflow:auto;word-break:break-word}
.raw-source summary{cursor:pointer;padding:4px 0}
</style>
